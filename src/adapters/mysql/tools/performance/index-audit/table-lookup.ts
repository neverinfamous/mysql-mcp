import { parseQualifiedTable } from "../../../../../utils/validators.js";
import type { ExistingIndex } from "./types.js";

/**
 * Group `information_schema.STATISTICS` rows by `(table, indexName)` into `indexesByTable`.
 */
export function groupStatisticsRows(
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
 * Resolve table indexes across both bare table names and schema-qualified keys.
 */
export function resolveTableIndexes(
  indexesByTable: Map<string, ExistingIndex[]>,
  table: string,
  targetTable?: string,
): ExistingIndex[] {
  const direct = indexesByTable.get(table);
  if (direct !== undefined) return direct;

  if (targetTable !== undefined) {
    const byTarget = indexesByTable.get(targetTable);
    if (byTarget !== undefined) return byTarget;

    const parsed = parseQualifiedTable(targetTable);
    if (parsed.table === table) {
      const bare = indexesByTable.get(parsed.table);
      if (bare !== undefined) return bare;
    }
  }

  return [];
}

/**
 * Build schema-aware WHERE predicates for `information_schema.key_column_usage`.
 */
export function buildFkSchemaTableFilter(targetTable?: string): {
  clause: string;
  params: unknown[];
} {
  if (!targetTable) {
    return {
      clause: " AND table_schema = DATABASE()",
      params: [],
    };
  }
  const parsed = parseQualifiedTable(targetTable);
  if (parsed.schema) {
    return {
      clause: " AND table_schema = ? AND table_name = ?",
      params: [parsed.schema, parsed.table],
    };
  }
  return {
    clause: " AND table_schema = DATABASE() AND table_name = ?",
    params: [parsed.table],
  };
}
