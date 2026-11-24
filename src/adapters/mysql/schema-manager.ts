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

export interface QueryExecutor {
  executeQuery(sql: string, params?: unknown[]): Promise<QueryResult>;
}

const MAX_CACHE_ENTRIES = 500;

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
    const tables = await this.listTables();
    const views = tables.filter((t) => t.type === "view");
    const realTables = tables.filter((t) => t.type === "table");

    // Performance optimization: fetch all indexes and columns in a single query instead of N+1
    const [indexes, allColumns] = await Promise.all([
      this.getAllIndexes(),
      this.getAllColumns(),
    ]);

    // Attach columns to tables and views
    for (const table of tables) {
      table.columns ??= allColumns.get(table.name) ?? [];
    }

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
    const cached = this.getCached(cacheKey) as IndexInfo[] | undefined;
    if (cached) return cached;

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
      const tableName = row["tableName"] as string;
      const indexName = row["name"] as string;
      const mapKey = `${tableName}.${indexName}`;
      const existing = indexMap.get(mapKey);

      if (existing) {
        existing.columns.push(row["columnName"] as string);
      } else {
        indexMap.set(mapKey, {
          name: indexName,
          tableName,
          columns: [row["columnName"] as string],
          unique: row["nonUnique"] === 0,
          type: row["type"] as "BTREE" | "HASH" | "FULLTEXT" | "SPATIAL",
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
    const cached = this.getCached(cacheKey) as
      | Map<string, ColumnInfo[]>
      | undefined;
    if (cached) return cached;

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
      const tableName = row["tableName"] as string;
      const columns = columnMap.get(tableName) ?? [];

      const characterSet = row["characterSet"] as string | undefined;
      const collation = row["collation"] as string | undefined;
      const comment = row["comment"] as string | undefined;
      columns.push({
        name: row["name"] as string,
        type: row["type"] as string,
        nullable: row["nullable"] === "YES",
        primaryKey: row["columnKey"] === "PRI",
        defaultValue: row["defaultValue"],
        autoIncrement: (row["extra"] as string)?.includes("auto_increment"),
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
    const cacheKey = `tables:${databaseName ?? this.getDbNamespace()}`;
    const cached = this.getCached(cacheKey) as TableInfo[] | undefined;
    if (cached) return cached;

    const schemaClause = databaseName
      ? "TABLE_SCHEMA = ?"
      : "TABLE_SCHEMA = DATABASE()";
    const params = databaseName ? [databaseName] : [];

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
      const engine = row["engine"] as string | undefined;
      const createTime = row["createTime"] as Date | undefined;
      const updateTime = row["updateTime"] as Date | undefined;
      const collation = row["collation"] as string | undefined;
      const comment = row["comment"] as string | undefined;
      return {
        name: row["name"] as string,
        type:
          (row["type"] as string) === "VIEW"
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
    const cached = this.getCached(cacheKey) as TableInfo | undefined;
    if (cached) return cached;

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
      const characterSet = (row["Collation"] as string | undefined)?.split("_")[0];
      const collation = row["Collation"] as string | undefined;
      const comment = row["Comment"] as string | undefined;
      return {
        name: row["Field"] as string,
        type: row["Type"] as string,
        nullable: row["Null"] === "YES",
        primaryKey: row["Key"] === "PRI",
        defaultValue: row["Default"],
        autoIncrement: (row["Extra"] as string)?.includes("auto_increment"),
        ...(characterSet !== undefined ? { characterSet } : {}),
        ...(collation !== undefined ? { collation } : {}),
        ...(comment !== undefined ? { comment } : {}),
      };
    });

    const tableRow = tableResult.rows?.[0];
    const tableEngine = tableRow?.["Engine"] as string | undefined;
    const tableCollation = tableRow?.["Collation"] as string | undefined;
    const tableComment = tableRow?.["Comment"] as string | undefined;

    const result: TableInfo = {
      name: tableName,
      type: tableRow?.["Comment"] === "VIEW" || (tableRow && tableRow["Engine"] == null) ? "view" : "table",
      ...(tableEngine !== undefined ? { engine: tableEngine } : {}),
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
      return values[0] as string;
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
      const name = row["Key_name"] as string;
      const existing = indexMap.get(name);

      if (existing) {
        existing.columns.push(row["Column_name"] as string);
      } else {
        indexMap.set(name, {
          name,
          tableName,
          columns: [row["Column_name"] as string],
          unique: row["Non_unique"] === 0,
          type: row["Index_type"] as "BTREE" | "HASH" | "FULLTEXT" | "SPATIAL",
          ...(row["Cardinality"] != null ? { cardinality: Number(row["Cardinality"]) } : {}),
        });
      }
    }

    return Array.from(indexMap.values());
  }
}
