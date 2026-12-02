import type {
  QueryResult,
  TableInfo,
  SchemaInfo,
  IndexInfo,
  ColumnInfo,
} from "../../types/index.js";
import { metrics } from "../../observability/metrics/index.js";
import { ValidationError } from "../../types/index.js";
import { escapeLikeLiteral } from "../../utils/validators.js";
import {
  getOptionalDate,
  getOptionalString,
  getString,
  isOneOf,
  isRecord,
} from "../../utils/type-guards.js";

export interface QueryExecutor {
  executeQuery(sql: string, params?: unknown[]): Promise<QueryResult>;
}

const MAX_CACHE_ENTRIES = 500;

const INDEX_TYPES = ["BTREE", "HASH", "FULLTEXT", "SPATIAL"] as const;

// [BOUNDARY] Cache holds unknown values; these guards only check the container shape.
function isIndexInfoArray(val: unknown): val is IndexInfo[] {
  return Array.isArray(val);
}
function isColumnInfoArray(val: unknown): val is ColumnInfo[] {
  return Array.isArray(val);
}
function isTableInfoArray(val: unknown): val is TableInfo[] {
  return Array.isArray(val);
}
function isTableInfo(val: unknown): val is TableInfo {
  return isRecord(val);
}

/**
 * Default cache TTL in milliseconds (configurable via METADATA_CACHE_TTL_MS env var)
 */
const parsedCacheTtl = Number.parseInt(
  process.env["METADATA_CACHE_TTL_MS"] ?? "30000",
  10,
);
const DEFAULT_CACHE_TTL_MS =
  Number.isFinite(parsedCacheTtl) && parsedCacheTtl >= 0
    ? parsedCacheTtl
    : 30000;

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

export class SchemaManager {
  private metadataCache = new Map<string, CacheEntry<unknown>>();
  private cacheTtlMs = DEFAULT_CACHE_TTL_MS;

  constructor(
    private executor: QueryExecutor,
    private getDefaultDatabase?: () => string | undefined,
  ) {}

  private getDbNamespace(): string {
    const db = this.getDefaultDatabase?.();
    return db !== undefined && db !== "" ? db : "default";
  }

  /**
   * Get cached value if not expired, refreshing LRU recency.
   */
  private getCached(key: string): unknown {
    const entry = this.metadataCache.get(key);
    if (!entry) {
      metrics.recordCacheMiss();
      return undefined;
    }
    if (Date.now() - entry.timestamp > this.cacheTtlMs) {
      this.metadataCache.delete(key);
      metrics.recordCacheEviction();
      metrics.setCacheItems(this.metadataCache.size);
      metrics.recordCacheMiss();
      return undefined;
    }
    this.metadataCache.delete(key);
    this.metadataCache.set(key, entry);
    metrics.recordCacheHit();
    return entry.data;
  }

  /**
   * Set cache value with bounded LRU eviction.
   */
  private setCache(key: string, data: unknown): void {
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
    this.metadataCache.clear();
    metrics.setCacheItems(0);
  }

  async getSchema(): Promise<SchemaInfo> {
    const cachedTables = await this.listTables();

    // Performance optimization: fetch all indexes and columns in a single query instead of N+1
    const [indexes, allColumns] = await Promise.all([
      this.getAllIndexes(),
      this.getAllColumns(),
    ]);

    // Clone cached table objects before attaching columns so listTables() cache stays immutable
    const enrichedTables = cachedTables.map((table) => ({
      ...table,
      columns: table.columns ?? allColumns.get(table.name) ?? [],
    }));
    const views = enrichedTables.filter((t) => t.type === "view");
    const realTables = enrichedTables.filter((t) => t.type === "table");

    return {
      tables: realTables,
      views,
      indexes,
    };
  }

  /**
   * Get all indexes across all tables in a single query
   * Performance optimization: eliminates N+1 query pattern
   */
  private async getAllIndexes(): Promise<IndexInfo[]> {
    const cacheKey = `all_indexes:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isIndexInfoArray(cached)) return cached;

    const result = await this.executor.executeQuery(`
            SELECT 
                s.TABLE_NAME as tableName,
                s.INDEX_NAME as name,
                s.NON_UNIQUE as nonUnique,
                s.COLUMN_NAME as columnName,
                s.INDEX_TYPE as type,
                s.CARDINALITY as cardinality
            FROM information_schema.STATISTICS s
            INNER JOIN information_schema.TABLES t 
                ON s.TABLE_SCHEMA = t.TABLE_SCHEMA AND s.TABLE_NAME = t.TABLE_NAME
            WHERE s.TABLE_SCHEMA = DATABASE()
              AND t.TABLE_TYPE = 'BASE TABLE'
            ORDER BY s.TABLE_NAME, s.INDEX_NAME, s.SEQ_IN_INDEX
        `);

    // Group columns by table+index name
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
        indexMap.set(mapKey, {
          name: indexName,
          tableName,
          columns: [columnName],
          unique: row["nonUnique"] === 0,
          type: isOneOf(rawType, INDEX_TYPES) ? rawType : "BTREE",
          ...(row["cardinality"] != null ? { cardinality: Number(row["cardinality"]) } : {}),
        });
      }
    }

    const indexes = Array.from(indexMap.values());
    this.setCache(cacheKey, indexes);
    return indexes;
  }

  /**
   * Get all columns across all tables in a single query
   * Performance optimization: eliminates N+1 query pattern
   */
  private async getAllColumns(): Promise<Map<string, ColumnInfo[]>> {
    const cacheKey = `all_columns:${this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (cached instanceof Map) {
      const restored = new Map<string, ColumnInfo[]>();
      for (const [k, v] of cached) {
        if (typeof k === "string" && isColumnInfoArray(v)) restored.set(k, v);
      }
      return restored;
    }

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
        ...(extra !== undefined
          ? { autoIncrement: extra.includes("auto_increment") }
          : {}),
        ...(characterSet !== undefined ? { characterSet } : {}),
        ...(collation !== undefined ? { collation } : {}),
        ...(comment !== undefined ? { comment } : {}),
      });

      if (columns.length === 1) {
        columnMap.set(tableName, columns);
      }
    }

    this.setCache(cacheKey, columnMap);
    return columnMap;
  }

  async listTables(databaseName?: string): Promise<TableInfo[]> {
    const normalizedDb =
      databaseName !== undefined && databaseName !== ""
        ? databaseName
        : undefined;
    const cacheKey = `tables:${normalizedDb ?? this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey);
    if (isTableInfoArray(cached)) return cached;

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
      return {
        name: getString(row, "name"),
        type:
          row["type"] === "VIEW"
            ? ("view" as const)
            : ("table" as const),
        ...(engine !== undefined ? { engine } : {}),
        ...(row["rowCount"] != null ? { rowCount: Number(row["rowCount"]) } : {}),
        ...(row["dataLength"] != null ? { dataLength: Number(row["dataLength"]) } : {}),
        ...(row["indexLength"] != null ? { indexLength: Number(row["indexLength"]) } : {}),
        ...(createTime !== undefined ? { createTime } : {}),
        ...(updateTime !== undefined ? { updateTime } : {}),
        ...(collation !== undefined ? { collation } : {}),
        ...(comment !== undefined ? { comment } : {}),
      };
    });

    this.setCache(cacheKey, tables);
    return tables;
  }

  async describeTable(tableName: string): Promise<TableInfo> {
    // Validate table name (allow schema.table format)
    if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(tableName)) {
      throw new ValidationError("Invalid table name");
    }

    const cacheKey = `describe:${tableName.includes(".") ? tableName : `${this.getDbNamespace()}.${tableName}`}`;
    const cached = this.getCached(cacheKey);
    if (isTableInfo(cached)) return cached;

    const [part1, part2] = tableName.split(".");
    let schemaName: string | undefined;
    let shortTableName: string;

    if (part2) {
      schemaName = part1;
      shortTableName = part2;
    } else {
      shortTableName = tableName;
    }

    // Performance optimization: run column and table queries in parallel
    const escapedSchema = schemaName ? `\`${schemaName.replace(/`/g, "``")}\`` : undefined;
    const escapedTable = `\`${shortTableName.replace(/`/g, "``")}\``;
    const qualifiedTable = escapedSchema ? `${escapedSchema}.${escapedTable}` : escapedTable;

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
        ...(extra !== undefined
          ? { autoIncrement: extra.includes("auto_increment") }
          : {}),
        ...(characterSet !== undefined ? { characterSet } : {}),
        ...(collation !== undefined ? { collation } : {}),
        ...(comment !== undefined ? { comment } : {}),
      };
    });

    const tableRow = tableResult.rows?.[0];
    const tableEngine =
      tableRow !== undefined ? getOptionalString(tableRow, "Engine") : undefined;
    const tableCollation =
      tableRow !== undefined
        ? getOptionalString(tableRow, "Collation")
        : undefined;
    const tableComment =
      tableRow !== undefined ? getOptionalString(tableRow, "Comment") : undefined;

    const result: TableInfo = {
      name: tableName,
      type: tableRow?.["Comment"] === "VIEW" || (tableRow && tableRow["Engine"] == null) ? "view" : "table",
      ...(tableEngine !== undefined
        ? { engine: tableEngine }
        : tableRow?.["Engine"] === null
          ? { engine: null }
          : {}),
      ...(tableRow?.["Rows"] != null ? { rowCount: Number(tableRow["Rows"]) } : {}),
      ...(tableCollation !== undefined ? { collation: tableCollation } : {}),
      ...(tableComment !== undefined ? { comment: tableComment } : {}),
      columns,
    };

    this.setCache(cacheKey, result);
    return result;
  }

  async listSchemas(): Promise<string[]> {
    const result = await this.executor.executeQuery(`SHOW DATABASES`);
    return (result.rows ?? []).map((row) => {
      const values = Object.values(row);
      return String(values[0]);
    });
  }

  /**
   * Get indexes for a table
   */
  async getTableIndexes(tableName: string): Promise<IndexInfo[]> {
    // Validate table name (allow schema.table format)
    if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(tableName)) {
      throw new ValidationError("Invalid table name");
    }

    const [part1, part2] = tableName.split(".");
    let schemaName: string | undefined;
    let shortTableName: string;

    if (part2) {
      schemaName = part1;
      shortTableName = part2;
    } else {
      shortTableName = tableName;
    }

    const targetTable = schemaName 
      ? `\`${schemaName}\`.\`${shortTableName}\`` 
      : `\`${shortTableName}\``;

    const result = await this.executor.executeQuery(`SHOW KEYS FROM ${targetTable}`);

    // Group columns by index name
    const indexMap = new Map<string, IndexInfo>();

    for (const row of result.rows ?? []) {
      const name = getString(row, "Key_name");
      const existing = indexMap.get(name);
      const columnName = getString(row, "Column_name");
      const rawType = row["Index_type"];

      if (existing) {
        existing.columns.push(columnName);
      } else {
        indexMap.set(name, {
          name,
          tableName,
          columns: [columnName],
          unique: row["Non_unique"] === 0,
          type: isOneOf(rawType, INDEX_TYPES) ? rawType : "BTREE",
          ...(row["Cardinality"] != null ? { cardinality: Number(row["Cardinality"]) } : {}),
        });
      }
    }

    return Array.from(indexMap.values());
  }
}
