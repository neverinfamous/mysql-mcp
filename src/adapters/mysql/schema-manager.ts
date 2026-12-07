import type { QueryResult, TableInfo, SchemaInfo, IndexInfo, ColumnInfo } from "../../types/index.js";
import { metrics } from "../../observability/metrics/index.js";
import {
  escapeIdentifier, escapeLikeLiteral, escapeQualifiedTable,
  parseQualifiedTable, validateQualifiedIdentifier,
} from "../../utils/validators.js";
import {
  getOptionalDate, getOptionalString, getString,
  isOneOf, isRecord, toFiniteNumber,
} from "../../utils/type-guards.js";

export interface QueryExecutor {
  executeQuery(sql: string, params?: unknown[]): Promise<QueryResult>;
}

const MAX_CACHE_ENTRIES = 500;

const INDEX_TYPES = ["BTREE", "HASH", "FULLTEXT", "SPATIAL"] as const;

function isTableInfo(val: unknown): val is TableInfo {
  return isRecord(val);
}
function isSchemaInfo(val: unknown): val is SchemaInfo {
  return (
    isRecord(val) &&
    Array.isArray(val["tables"]) &&
    Array.isArray(val["views"]) &&
    Array.isArray(val["indexes"])
  );
}
function isIndexInfoArray(val: unknown): val is IndexInfo[] {
  return Array.isArray(val);
}
function isTableInfoArray(val: unknown): val is TableInfo[] {
  return Array.isArray(val);
}
function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((v) => typeof v === "string");
}
function isColumnMap(val: unknown): val is Map<string, ColumnInfo[]> {
  return val instanceof Map;
}

/**
 * Default cache TTL in milliseconds (configurable via METADATA_CACHE_TTL_MS env var)
 */
const rawCacheTtl = (process.env["METADATA_CACHE_TTL_MS"] ?? "30000").trim();
const parsedCacheTtl = /^(?:0|[1-9]\d*)$/.test(rawCacheTtl)
  ? Number(rawCacheTtl)
  : Number.NaN;
const DEFAULT_CACHE_TTL_MS = Number.isSafeInteger(parsedCacheTtl)
  ? parsedCacheTtl
  : 30000;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

export class SchemaManager {
  private metadataCache = new Map<string, CacheEntry<unknown>>();
  private inflight = new Map<string, Promise<unknown>>();
  private cacheTtlMs = DEFAULT_CACHE_TTL_MS;

  constructor(
    private executor: QueryExecutor,
    private getDefaultDatabase?: () => string | undefined,
  ) {}

  private getDbNamespace(): string {
    const db = this.getDefaultDatabase?.();
    return db !== undefined && db !== "" ? db : "default";
  }

  /** Get cached value if not expired, refreshing LRU recency. */
  private getCached(key: string, recordMetrics = true): unknown {
    const entry = this.metadataCache.get(key);
    if (!entry) {
      if (recordMetrics) metrics.recordCacheMiss();
      return undefined;
    }
    if (Date.now() - entry.timestamp > this.cacheTtlMs) {
      this.metadataCache.delete(key);
      metrics.recordCacheEviction();
      metrics.setCacheItems(this.metadataCache.size);
      if (recordMetrics) metrics.recordCacheMiss();
      return undefined;
    }
    this.metadataCache.delete(key);
    this.metadataCache.set(key, entry);
    if (recordMetrics) metrics.recordCacheHit();
    return entry.data;
  }

  private cacheGeneration = 0;

  /** Set cache value with bounded LRU eviction. */
  private setCache(
    key: string,
    data: unknown,
    expectedGen = this.cacheGeneration,
  ): void {
    if (expectedGen !== this.cacheGeneration) return;
    if (this.metadataCache.has(key)) {
      this.metadataCache.delete(key);
    }
    while (this.metadataCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.metadataCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.metadataCache.delete(oldestKey);
      metrics.recordCacheEviction();
    }
    this.metadataCache.set(key, { data, timestamp: Date.now() });
    metrics.setCacheItems(this.metadataCache.size);
  }

  /**
   * Clear all cached metadata (useful after schema changes)
   */
  clearCache(): void {
    this.cacheGeneration++;
    this.metadataCache.clear();
    this.inflight.clear();
    metrics.setCacheItems(0);
  }

  private runCoalesced<T>(
    cacheKey: string,
    guard: (val: unknown) => val is T,
    loader: (gen: number) => Promise<T>,
  ): Promise<T> {
    const existing = this.inflight.get(cacheKey);
    if (existing !== undefined) {
      return existing.then((val) =>
        guard(val) ? val : loader(this.cacheGeneration),
      );
    }
    const gen = this.cacheGeneration;
    const pending = loader(gen).finally(() => {
      if (this.inflight.get(cacheKey) === pending) {
        this.inflight.delete(cacheKey);
      }
    });
    this.inflight.set(cacheKey, pending);
    return pending;
  }

  async getSchema(): Promise<SchemaInfo> {
    const cacheKey = `schema:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isSchemaInfo(cached)) return cached;

    return this.runCoalesced(cacheKey, isSchemaInfo, async (gen) => {
      // Performance optimization: fetch tables, indexes, and columns concurrently in 1 RTT
      const [cachedTables, indexes, allColumns] = await Promise.all([
        this.listTables(),
        this.getAllIndexes(),
        this.getAllColumns(),
      ]);

      // [INVARIANT]: Clone cached table objects before attaching columns so listTables() cache stays immutable.
      const realTables: TableInfo[] = [];
      const views: TableInfo[] = [];
      const realTableNames = new Set<string>();
      for (const table of cachedTables) {
        const enriched: TableInfo = {
          ...table,
          columns: table.columns ?? allColumns.get(table.name) ?? [],
        };
        if (enriched.type === "view") {
          views.push(enriched);
        } else if (enriched.type === "table") {
          realTables.push(enriched);
          realTableNames.add(enriched.name);
        }
      }

      const filteredIndexes =
        realTableNames.size > 0
          ? indexes.filter((idx) => realTableNames.has(idx.tableName))
          : indexes;

      const schemaInfo: SchemaInfo = {
        tables: realTables,
        views,
        indexes: filteredIndexes,
      };
      this.setCache(cacheKey, schemaInfo, gen);
      return schemaInfo;
    });
  }

  /**
   * Get all indexes across all tables in a single query
   * Performance optimization: eliminates N+1 query pattern
   */
  private async getAllIndexes(): Promise<IndexInfo[]> {
    const cacheKey = `all_indexes:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isIndexInfoArray(cached)) return cached;

    return this.runCoalesced(cacheKey, isIndexInfoArray, async (gen) => {
      const result = await this.executor.executeQuery(`
            SELECT 
                TABLE_NAME as tableName,
                INDEX_NAME as name,
                NON_UNIQUE as nonUnique,
                COLUMN_NAME as columnName,
                INDEX_TYPE as type,
                CARDINALITY as cardinality
            FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX
        `);

      const indexMap = new Map<string, IndexInfo>();
      for (const row of result.rows ?? []) {
        const tableName = getString(row, "tableName");
        const indexName = getString(row, "name");
        const mapKey = `${tableName}.${indexName}`;
        const existing = indexMap.get(mapKey);
        const columnName = getString(row, "columnName");
        const rawType = row["type"];
        if (existing) {
          existing.columns.push(columnName);
        } else {
          const cardinality = toFiniteNumber(row["cardinality"]);
          indexMap.set(mapKey, {
            name: indexName,
            tableName,
            columns: [columnName],
            unique: row["nonUnique"] === 0,
            type: isOneOf(rawType, INDEX_TYPES) ? rawType : "BTREE",
            ...(cardinality !== null ? { cardinality } : {}),
          });
        }
      }

      const indexes = Array.from(indexMap.values());
      this.setCache(cacheKey, indexes, gen);
      return indexes;
    });
  }

  private async getAllColumns(): Promise<Map<string, ColumnInfo[]>> {
    const cacheKey = `all_columns:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isColumnMap(cached)) {
      return cached;
    }

    return this.runCoalesced(cacheKey, isColumnMap, async (gen) => {
      const result = await this.executor.executeQuery(`
            SELECT 
                TABLE_NAME as tableName,
                COLUMN_NAME as name,
                DATA_TYPE as type,
                IS_NULLABLE as nullable,
                COLUMN_KEY as columnKey,
                COLUMN_DEFAULT as defaultValue,
                EXTRA as extra,
                CHARACTER_SET_NAME as characterSet,
                COLLATION_NAME as collation,
                COLUMN_COMMENT as comment
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE()
            ORDER BY TABLE_NAME, ORDINAL_POSITION
        `);

      const columnMap = new Map<string, ColumnInfo[]>();
      for (const row of result.rows ?? []) {
        const tableName = getString(row, "tableName");
        const columns = columnMap.get(tableName) ?? [];
        const characterSet = getOptionalString(row, "characterSet");
        const collation = getOptionalString(row, "collation");
        const comment = getOptionalString(row, "comment");
        const extra = getOptionalString(row, "extra");
        columns.push({
          name: getString(row, "name"),
          type: getString(row, "type"),
          nullable: row["nullable"] === "YES",
          primaryKey: row["columnKey"] === "PRI",
          defaultValue: row["defaultValue"],
          ...(extra !== undefined ? { autoIncrement: extra.includes("auto_increment") } : {}),
          ...(characterSet !== undefined ? { characterSet } : {}),
          ...(collation !== undefined ? { collation } : {}),
          ...(comment !== undefined ? { comment } : {}),
        });
        if (columns.length === 1) columnMap.set(tableName, columns);
      }

      this.setCache(cacheKey, columnMap, gen);
      return columnMap;
    });
  }

  async listTables(databaseName?: string): Promise<TableInfo[]> {
    const normalizedDb =
      databaseName !== undefined && databaseName !== ""
        ? databaseName
        : undefined;
    const cacheKey = `tables:${normalizedDb ?? this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isTableInfoArray(cached)) return cached;

    return this.runCoalesced(cacheKey, isTableInfoArray, async (gen) => {
      const schemaClause = normalizedDb !== undefined
        ? "TABLE_SCHEMA = ?"
        : "TABLE_SCHEMA = DATABASE()";
      const params = normalizedDb !== undefined ? [normalizedDb] : [];
      const result = await this.executor.executeQuery(
        `
            SELECT 
                TABLE_NAME as name,
                TABLE_TYPE as type,
                ENGINE as engine,
                TABLE_ROWS as rowCount,
                DATA_LENGTH as dataLength,
                INDEX_LENGTH as indexLength,
                CREATE_TIME as createTime,
                UPDATE_TIME as updateTime,
                TABLE_COLLATION as collation,
                TABLE_COMMENT as comment
            FROM information_schema.TABLES
            WHERE ${schemaClause}
            ORDER BY TABLE_NAME
        `,
        params,
      );

      const tables: TableInfo[] = (result.rows ?? []).map((row) => {
        const engine = getOptionalString(row, "engine");
        const createTime = getOptionalDate(row, "createTime");
        const updateTime = getOptionalDate(row, "updateTime");
        const collation = getOptionalString(row, "collation");
        const comment = getOptionalString(row, "comment");
        const rowCount = toFiniteNumber(row["rowCount"]);
        const dataLength = toFiniteNumber(row["dataLength"]);
        const indexLength = toFiniteNumber(row["indexLength"]);
        return {
          name: getString(row, "name"),
          type: row["type"] === "VIEW" ? ("view" as const) : ("table" as const),
          ...(engine !== undefined ? { engine } : {}),
          ...(rowCount !== null ? { rowCount } : {}),
          ...(dataLength !== null ? { dataLength } : {}),
          ...(indexLength !== null ? { indexLength } : {}),
          ...(createTime !== undefined ? { createTime } : {}),
          ...(updateTime !== undefined ? { updateTime } : {}),
          ...(collation !== undefined ? { collation } : {}),
          ...(comment !== undefined ? { comment } : {}),
        };
      });

      this.setCache(cacheKey, tables, gen);
      return tables;
    });
  }

  async describeTable(tableName: string): Promise<TableInfo> {
    validateQualifiedIdentifier(tableName, "table");

    const cacheKey = `describe:${tableName.includes(".") ? tableName : `${this.getDbNamespace()}.${tableName}`}`;
    const cached = this.getCached(cacheKey);
    if (isTableInfo(cached)) return cached;

    return this.runCoalesced(cacheKey, isTableInfo, async (gen) => {
      const { schema: schemaName, table: shortTableName } = parseQualifiedTable(tableName);
      const escapedSchema =
        schemaName !== undefined && schemaName !== ""
          ? `\`${escapeIdentifier(schemaName)}\``
          : undefined;
      const qualifiedTable = escapeQualifiedTable(tableName);

      const [columnsResult, tableResult] = await Promise.all([
        this.executor.executeQuery(`SHOW FULL COLUMNS FROM ${qualifiedTable}`),
        this.executor.executeQuery(`SHOW TABLE STATUS ${escapedSchema ? `FROM ${escapedSchema} ` : ''}LIKE '${escapeLikeLiteral(shortTableName)}'`),
      ]);

      const columns: ColumnInfo[] = (columnsResult.rows ?? []).map((row) => {
        const collation = getOptionalString(row, "Collation");
        const characterSet = collation?.split("_")[0];
        const comment = getOptionalString(row, "Comment");
        const extra = getOptionalString(row, "Extra");
        return {
          name: getString(row, "Field"),
          type: getString(row, "Type"),
          nullable: row["Null"] === "YES",
          primaryKey: row["Key"] === "PRI",
          defaultValue: row["Default"],
          ...(extra !== undefined ? { autoIncrement: extra.includes("auto_increment") } : {}),
          ...(characterSet !== undefined ? { characterSet } : {}),
          ...(collation !== undefined ? { collation } : {}),
          ...(comment !== undefined ? { comment } : {}),
        };
      });

      const tableRow = tableResult.rows?.[0];
      const tableEngine =
        tableRow !== undefined ? getOptionalString(tableRow, "Engine") : undefined;
      const tableCollation =
        tableRow !== undefined ? getOptionalString(tableRow, "Collation") : undefined;
      const tableComment =
        tableRow !== undefined ? getOptionalString(tableRow, "Comment") : undefined;

      const tableRowCount =
        tableRow !== undefined ? toFiniteNumber(tableRow["Rows"]) : null;
      const result: TableInfo = {
        name: tableName,
        type: tableRow?.["Comment"] === "VIEW" || (tableRow && tableRow["Engine"] == null) ? "view" : "table",
        ...(tableEngine !== undefined
          ? { engine: tableEngine }
          : tableRow?.["Engine"] === null
            ? { engine: null }
            : {}),
        ...(tableRowCount !== null ? { rowCount: tableRowCount } : {}),
        ...(tableCollation !== undefined ? { collation: tableCollation } : {}),
        ...(tableComment !== undefined ? { comment: tableComment } : {}),
        columns,
      };

      this.setCache(cacheKey, result, gen);
      return result;
    });
  }

  async listSchemas(): Promise<string[]> {
    const cacheKey = `schemas:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isStringArray(cached)) return cached;

    return this.runCoalesced(cacheKey, isStringArray, async (gen) => {
      const result = await this.executor.executeQuery(`SHOW DATABASES`);
      const schemas = (result.rows ?? []).map((row) => {
        const values = Object.values(row);
        return String(values[0]);
      });
      this.setCache(cacheKey, schemas, gen);
      return schemas;
    });
  }

  async getTableIndexes(tableName: string): Promise<IndexInfo[]> {
    validateQualifiedIdentifier(tableName, "table");
    const dbNs = this.getDbNamespace();
    const dotIdx = tableName.indexOf(".");
    const isDefaultDbTable =
      dotIdx === -1 || tableName.slice(0, dotIdx) === dbNs;
    const cacheKey = `indexes:${dotIdx !== -1 ? tableName : `${dbNs}.${tableName}`}`;
    const cached = this.getCached(cacheKey);
    if (isIndexInfoArray(cached)) return cached;

    const gen = this.cacheGeneration;
    if (isDefaultDbTable) {
      const allKey = `all_indexes:${dbNs}`;
      let allIndexes = this.getCached(allKey, false);
      if (!isIndexInfoArray(allIndexes)) {
        const pendingAll = this.inflight.get(allKey);
        if (pendingAll !== undefined) allIndexes = await pendingAll;
      }
      if (isIndexInfoArray(allIndexes)) {
        const bareTable = dotIdx === -1 ? tableName : tableName.slice(dotIdx + 1);
        const filtered = allIndexes.filter((idx) => idx.tableName === bareTable);
        this.setCache(cacheKey, filtered, gen);
        return filtered;
      }
    }

    return this.runCoalesced(cacheKey, isIndexInfoArray, async (coalescedGen) => {
      const targetTable = escapeQualifiedTable(tableName);
      const result = await this.executor.executeQuery(`SHOW KEYS FROM ${targetTable}`);
      const indexMap = new Map<string, IndexInfo>();

      for (const row of result.rows ?? []) {
        const name = getString(row, "Key_name");
        const existing = indexMap.get(name);
        const columnName = getString(row, "Column_name");
        const rawType = row["Index_type"];
        if (existing) {
          existing.columns.push(columnName);
        } else {
          const cardinality = toFiniteNumber(row["Cardinality"]);
          indexMap.set(name, {
            name,
            tableName,
            columns: [columnName],
            unique: row["Non_unique"] === 0,
            type: isOneOf(rawType, INDEX_TYPES) ? rawType : "BTREE",
            ...(cardinality !== null ? { cardinality } : {}),
          });
        }
      }

      const indexes = Array.from(indexMap.values());
      this.setCache(cacheKey, indexes, coalescedGen);
      return indexes;
    });
  }
}
