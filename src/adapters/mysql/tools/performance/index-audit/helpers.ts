import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import { ValidationError } from "../../../../../types/modules/errors.js";
import { logger } from "../../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../../utils/log-sanitizer.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";
import {
  escapeIdentifier,
  escapeLikeLiteral,
  escapeQualifiedTable,
  parseQualifiedTable,
} from "../../../../../utils/validators.js";
import type { ExistingIndex, IndexFinding } from "./types.js";
export { analyzeQueriesWithExplain } from "./explain-helpers.js";

export const MAX_AUDIT_CONCURRENCY = 8;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  function runNext(): Promise<void> {
    if (nextIndex >= items.length) return Promise.resolve();
    const idx = nextIndex++;
    const item = items[idx];
    if (item === undefined) return runNext();
    return fn(item, idx).then((res) => {
      results[idx] = res;
      return runNext();
    });
  }
  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  return results;
}

/** Ensure the table exists if one was specifically requested and return its column names */
export async function validateTable(adapter: MySQLAdapter, table: string): Promise<string[]> {
  const tableInfo = await adapter.describeTable(table);
  if (!tableInfo.columns || tableInfo.columns.length === 0) {
    throw new ValidationError(`Table '${table}' does not exist`);
  }
  return tableInfo.columns.map((c) => c.name);
}

export interface BulkDatabaseMetadata {
  indexesByTable: Map<string, ExistingIndex[]>;
  columnsByTable: Map<string, string[]>;
}

function groupStatisticsRows(
  statRows: Record<string, unknown>[],
  indexesByTable: Map<string, ExistingIndex[]>,
): void {
  const groupedIndexes = new Map<string, ExistingIndex>();
  for (const row of statRows) {
    const table = row["TABLE_NAME"];
    const indexName = row["INDEX_NAME"];
    const colName = row["COLUMN_NAME"];
    if (
      typeof table !== "string" ||
      typeof indexName !== "string" ||
      typeof colName !== "string"
    ) {
      continue;
    }
    const groupKey = `${table}\0${indexName}`;
    let entry = groupedIndexes.get(groupKey);
    if (!entry) {
      entry = {
        name: indexName,
        table,
        columns: [],
        unique: Number(row["NON_UNIQUE"] ?? 1) === 0,
        type:
          typeof row["INDEX_TYPE"] === "string" && row["INDEX_TYPE"] !== ""
            ? row["INDEX_TYPE"]
            : "BTREE",
      };
      groupedIndexes.set(groupKey, entry);
      let tableList = indexesByTable.get(table);
      if (!tableList) {
        tableList = [];
        indexesByTable.set(table, tableList);
      }
      tableList.push(entry);
    }
    entry.columns.push(colName);
  }
}

/**
 * Bulk-fetch all user-created indexes and column names from information_schema in 2 parallel queries.
 * Returns null if information_schema is unavailable/restricted or returns unshaped rows,
 * allowing callers to fall back to SHOW TABLES + per-table inspection.
 */
export async function bulkFetchDatabaseMetadata(
  adapter: MySQLAdapter,
): Promise<BulkDatabaseMetadata | null> {
  try {
    const [statsRes, colsRes] = await Promise.all([
      adapter.executeReadQuery(
        `SELECT TABLE_NAME, INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE
         FROM information_schema.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE()
         ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`,
      ),
      adapter.executeReadQuery(
        `SELECT TABLE_NAME, COLUMN_NAME
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
         ORDER BY TABLE_NAME, ORDINAL_POSITION`,
      ),
    ]);

    const statRows = statsRes.rows ?? [];
    const colRows = colsRes.rows ?? [];
    // [BOUNDARY]: ProxySQL or restricted information_schema queries can omit TABLE_NAME; return null to trigger SHOW TABLES fallback.
    if (
      (statRows.length > 0 && statRows[0]?.["TABLE_NAME"] === undefined) ||
      (colRows.length > 0 && colRows[0]?.["TABLE_NAME"] === undefined)
    ) {
      return null;
    }

    const columnsByTable = new Map<string, string[]>();
    const indexesByTable = new Map<string, ExistingIndex[]>();

    for (const row of colRows) {
      const table = row["TABLE_NAME"];
      const col = row["COLUMN_NAME"];
      if (typeof table !== "string" || typeof col !== "string") continue;
      let cols = columnsByTable.get(table);
      if (!cols) {
        cols = [];
        columnsByTable.set(table, cols);
        indexesByTable.set(table, []);
      }
      cols.push(col);
    }

    groupStatisticsRows(statRows, indexesByTable);

    return { indexesByTable, columnsByTable };
  } catch (err: unknown) {
    logger.debug(
      `Bulk information_schema audit query unavailable, falling back: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Get all user-created indexes grouped by table */
export async function getAllUserIndexes(
  adapter: MySQLAdapter,
  table?: string,
): Promise<Map<string, ExistingIndex[]>> {
  const byTable = new Map<string, ExistingIndex[]>();

  if (table) {
    const indexes = await adapter.getTableIndexes(table);
    byTable.set(
      table,
      indexes.map((i) => ({
        name: i.name,
        table,
        columns: i.columns,
        unique: i.unique,
        type: i.type,
      })),
    );
    return byTable;
  }

  // Get all indexes across the database using SHOW commands for ProxySQL compatibility
  const tables: string[] = [];
  try {
    const tablesResult = await adapter.executeReadQuery("SHOW TABLES");
    const rows = tablesResult.rows ?? [];
    for (const r of rows) {
      const vals = Object.values(r);
      if (vals.length > 0 && typeof vals[0] === "string") {
        tables.push(vals[0]);
      }
    }
  } catch (err) {
    throw new ValidationError(`Failed to list tables: ${err instanceof Error ? err.message : String(err)}`);
  }

  await mapWithConcurrency(tables, MAX_AUDIT_CONCURRENCY, async (t) => {
    try {
      const indexes = await adapter.getTableIndexes(t);
      byTable.set(
        t,
        indexes.map((i) => ({
          name: i.name,
          table: t,
          columns: i.columns,
          unique: i.unique,
          type: i.type,
        })),
      );
    } catch (err) {
      // Ignore errors for individual tables (e.g. views)
      logger.debug(`Skipping index lookup for table '${t}': ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  return byTable;
}

/**
 * Check 1: Redundant indexes (prefix duplicates)
 * An index on (A) is redundant if an index on (A, B) exists on the same table.
 */
export function detectRedundantIndexes(
  indexesByTable: Map<string, ExistingIndex[]>,
): IndexFinding[] {
  const findings: IndexFinding[] = [];

  for (const tableIndexes of indexesByTable.values()) {
    for (let i = 0; i < tableIndexes.length; i++) {
      const shorter = tableIndexes[i];
      if (!shorter || shorter.name === "PRIMARY") continue;

      for (let j = 0; j < tableIndexes.length; j++) {
        if (i === j) continue;
        const longer = tableIndexes[j];
        if (!longer) continue;

        if (
          shorter.columns.length < longer.columns.length &&
          shorter.columns.every((col, k) => col === longer.columns[k])
        ) {
          findings.push({
            type: "redundant",
            severity: "warning",
            table: shorter.table,
            index: shorter.name,
            redundantOf: longer.name,
            rationale: `Columns (${shorter.columns.join(", ")}) are a strict prefix of index \`${longer.name}\` (${longer.columns.join(", ")})`,
            suggestion: `Consider dropping \`${shorter.name}\` as it is redundant. The database can use \`${longer.name}\` for these queries instead.`,
            createStatement: `DROP INDEX \`${escapeIdentifier(shorter.name)}\` ON ${escapeQualifiedTable(shorter.table)};`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Format a safe MySQL-valid CREATE INDEX DDL statement for qualified or bare table names.
 */
function buildIndexCreateStatement(table: string, column: string): string {
  const bareTable = parseQualifiedTable(table).table;
  const rawName = `idx_${bareTable}_${column}`.replace(/[^a-zA-Z0-9_]/g, "_");
  const idxName = rawName.slice(0, 64);
  return `CREATE INDEX \`${escapeIdentifier(idxName)}\` ON ${escapeQualifiedTable(table)}(\`${escapeIdentifier(column)}\`);`;
}

/**
 * Check 2: Missing FK indexes
 */
export async function detectMissingFkIndexes(
  adapter: MySQLAdapter,
  indexesByTable: Map<string, ExistingIndex[]>,
  targetTable?: string,
  warnings?: string[],
): Promise<IndexFinding[]> {
  const findings: IndexFinding[] = [];

  let query = `
    SELECT table_name, column_name, referenced_table_name, referenced_column_name
    FROM information_schema.key_column_usage
    WHERE referenced_table_name IS NOT NULL
      AND table_schema = DATABASE()
  `;

  const params: unknown[] = [];
  if (targetTable) {
    query += " AND table_name = ?";
    params.push(targetTable);
  }

  try {
    const result = await adapter.executeReadQuery(query, params);
    const fks = (result.rows ?? []);

    for (const row of fks) {
      const table = typeof row["TABLE_NAME"] === "string" ? row["TABLE_NAME"] : "";
      const column = typeof row["COLUMN_NAME"] === "string" ? row["COLUMN_NAME"] : "";

      const tableIndexes = indexesByTable.get(table) ?? [];
      const isIndexed = tableIndexes.some((idx) => idx.columns[0] === column);

      if (!isIndexed) {
        findings.push({
          type: "missing_fk_index",
          severity: "warning",
          table,
          column,
          rationale: `Column \`${column}\` is a foreign key but lacks an index. This slows down JOINs and cascading deletes/updates.`,
          suggestion: `Create an index on \`${column}\` to improve referential integrity checks and JOIN performance.`,
          createStatement: buildIndexCreateStatement(table, column),
        });
      }
    }
  } catch (err: unknown) {
    const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
    logger.warn("Failed to inspect foreign keys in information_schema.key_column_usage", {
      table: targetTable,
      error: msg,
    });
    warnings?.push(`Foreign key index audit skipped: ${msg}`);
  }

  return findings;
}

/**
 * Check 3: Large tables without secondary indexes
 */
export async function detectUnindexedTables(
  adapter: MySQLAdapter,
  indexesByTable: Map<string, ExistingIndex[]>,
  targetTable?: string,
  warnings?: string[],
): Promise<IndexFinding[]> {
  const findings: IndexFinding[] = [];

  let query = "SHOW TABLE STATUS";

  if (targetTable) {
    const parsed = parseQualifiedTable(targetTable);
    if (parsed.schema) {
      query += ` FROM \`${escapeIdentifier(parsed.schema)}\``;
    }
    query += ` LIKE '${escapeLikeLiteral(parsed.table)}'`;
  }

  try {
    const result = await adapter.executeReadQuery(query);
    const tables = (result.rows ?? []);

    for (const row of tables) {
      const tableVal = row["Name"] ?? row["name"] ?? row["NAME"];
      const engineVal = row["Engine"] ?? row["engine"] ?? row["ENGINE"];
      const rowsVal = row["Rows"] ?? row["rows"] ?? row["ROWS"];

      const table = typeof tableVal === "string" ? tableVal : "";
      const engine = typeof engineVal === "string" ? engineVal : "";
      const rowCount = toFiniteNumber(rowsVal) ?? 0;

      // Skip views and system tables
      if (!table || !engine || rowCount < 1000) continue;

      const tableIndexes = indexesByTable.get(table) ?? [];
      const hasSecondary = tableIndexes.some((idx) => idx.name !== "PRIMARY");

      if (!hasSecondary) {
        findings.push({
          type: "unindexed_large_table",
          severity: "info",
          table,
          rationale: `Table \`${table}\` has ${rowCount} rows but no secondary indexes.`,
          suggestion: "Consider analyzing query patterns to add secondary indexes, otherwise queries will rely on full table scans.",
        });
      }
    }
  } catch (err: unknown) {
    const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
    logger.warn("Failed to read SHOW TABLE STATUS for unindexed table detection", {
      table: targetTable,
      error: msg,
    });
    warnings?.push(`Unindexed table audit skipped: ${msg}`);
  }

  return findings;
}

function evaluateHeuristicColumns(
  table: string,
  colNames: readonly string[],
  indexesByTable: Map<string, ExistingIndex[]>,
  findings: IndexFinding[],
): void {
  const tableIndexes = indexesByTable.get(table) ?? [];
  const indexedColumns = new Set(tableIndexes.flatMap((i) => i.columns));

  for (const colName of colNames) {
    if (indexedColumns.has(colName)) continue;

    let rationale = "";

    if (colName.endsWith("_id") || colName === "id") {
      rationale = "Foreign key or ID column often benefits from indexing";
    } else if (
      ["created_at", "updated_at", "date", "timestamp"].some((s) =>
        colName.includes(s),
      )
    ) {
      rationale = "Timestamp columns often used in range queries";
    } else if (
      colName === "status" ||
      colName === "type" ||
      colName === "category"
    ) {
      rationale = "Status/type columns often used in filtering";
    }

    if (rationale) {
      findings.push({
        type: "heuristic",
        severity: "info",
        table,
        column: colName,
        columns: [colName],
        rationale,
        suggestion: `Consider adding an index on \`${colName}\`.`,
        createStatement: buildIndexCreateStatement(table, colName),
      });
    }
  }
}

/**
 * Check 5: Legacy heuristic matching for column names
 * Used when no specific queries are provided.
 */
export async function heuristicColumnRecommendations(
  adapter: MySQLAdapter,
  indexesByTable: Map<string, ExistingIndex[]>,
  targetTable?: string,
  warnings?: string[],
  columnsByTable?: Map<string, string[]>,
): Promise<IndexFinding[]> {
  const findings: IndexFinding[] = [];

  const tablesToAnalyze = targetTable
    ? [targetTable]
    : Array.from(indexesByTable.keys());

  if (columnsByTable) {
    for (const table of tablesToAnalyze) {
      const colNames = columnsByTable.get(table);
      if (!colNames) continue;
      evaluateHeuristicColumns(table, colNames, indexesByTable, findings);
    }
    return findings;
  }

  await mapWithConcurrency(tablesToAnalyze, MAX_AUDIT_CONCURRENCY, async (table) => {
    try {
      const tableInfo = await adapter.describeTable(table);
      if (!tableInfo.columns) return;
      evaluateHeuristicColumns(
        table,
        tableInfo.columns.map((c) => c.name),
        indexesByTable,
        findings,
      );
    } catch (err: unknown) {
      const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
      logger.warn("Failed to inspect table columns for heuristic index recommendations", {
        table,
        error: msg,
      });
      warnings?.push(`Heuristic index audit skipped for ${sanitizeLogText(table)}: ${msg}`);
    }
  });

  return findings;
}
