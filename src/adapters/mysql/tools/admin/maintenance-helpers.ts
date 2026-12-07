/**
 * MySQL Admin Tools - Table Maintenance Helpers
 */

import { ErrorCategory } from "../../../../types/modules/error-types.js";
import { ValidationError } from "../../../../types/index.js";
import {
  escapeIdentifier,
  parseQualifiedTable,
} from "../../../../utils/validators.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { withTokenEstimate } from "../core/error-helpers.js";

export interface TableExistenceCheck {
  foundTables: Set<string>;
  notFound: string[];
  errorResponse?: Record<string, unknown>;
}

/**
 * Verify that all target tables exist before executing maintenance DDL.
 */
export async function checkTablesExist(
  adapter: MySQLAdapter,
  tables: string[],
): Promise<TableExistenceCheck> {
  const bySchema = new Map<string, { fullName: string; bareName: string }[]>();
  for (const fullName of tables) {
    const { schema, table: bareName } = parseQualifiedTable(fullName);
    const key = schema ?? "";
    const group = bySchema.get(key);
    if (group) {
      group.push({ fullName, bareName });
    } else {
      bySchema.set(key, [{ fullName, bareName }]);
    }
  }

  const foundTables = new Set<string>();
  const batchEntries = Array.from(bySchema.entries());
  await Promise.all(
    batchEntries.map(async ([schemaKey, group]) => {
      const bareNames = group.map((g) => g.bareName);
      const placeholders = bareNames.map(() => "?").join(", ");
      const query =
        schemaKey !== ""
          ? `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders})`
          : `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`;
      const args = schemaKey !== "" ? [schemaKey, ...bareNames] : bareNames;
      const res = await adapter.executeReadQuery(query, args);
      const rows = res.rows ?? [];
      const hasTableNameCol = rows.some((r) => typeof r["TABLE_NAME"] === "string");
      if (!hasTableNameCol && rows.length > 0) {
        for (const item of group) {
          foundTables.add(item.fullName);
        }
        return;
      }
      const existingNames = new Set(
        rows
          .map((r) => r["TABLE_NAME"])
          .filter((v): v is string => typeof v === "string")
          .map((v) => v.toLowerCase()),
      );
      for (const item of group) {
        if (existingNames.has(item.bareName.toLowerCase())) {
          foundTables.add(item.fullName);
        }
      }
    }),
  );

  const notFound = tables.filter((t) => !foundTables.has(t));
  if (notFound.length === 0) {
    return { foundTables, notFound };
  }

  return {
    foundTables,
    notFound,
    errorResponse: withTokenEstimate({
      success: false,
      error: `Tables not found: ${notFound.join(", ")}`,
      code: "MAINTENANCE_ERROR",
      category: ErrorCategory.RESOURCE,
      recoverable: false,
      details: { notFound },
    }),
  };
}

/**
 * Format maintenance table output rows, surfacing any Msg_type === "error" row as failure.
 */
export function formatMaintenanceResult(
  rows: Record<string, unknown>[],
): Record<string, unknown> {
  const errorRow = rows.find(
    (r) => String(r["Msg_type"]).toLowerCase() === "error",
  );
  if (errorRow) {
    return withTokenEstimate({
      success: false,
      error: String(errorRow["Msg_text"]),
      code: "MAINTENANCE_ERROR",
      category: ErrorCategory.RESOURCE,
      recoverable: false,
      details: { results: rows },
    });
  }
  return withTokenEstimate({
    success: true,
    data: { results: rows, rowCount: rows.length },
  });
}

function buildHistogramColumnsQuery(
  hasSchema: boolean,
  placeholders: string,
): string {
  const schemaExpr = hasSchema ? "?" : "DATABASE()";
  return `SELECT c.TABLE_NAME AS tableName, c.COLUMN_NAME AS columnName
     FROM information_schema.COLUMNS c
     WHERE c.TABLE_SCHEMA = ${schemaExpr} AND c.TABLE_NAME IN (${placeholders})
       AND NOT EXISTS (
         SELECT 1 FROM information_schema.STATISTICS s
         WHERE s.TABLE_SCHEMA = c.TABLE_SCHEMA
           AND s.TABLE_NAME = c.TABLE_NAME
           AND s.COLUMN_NAME = c.COLUMN_NAME
           AND s.NON_UNIQUE = 0
           AND s.SEQ_IN_INDEX = 1
           AND NOT EXISTS (
             SELECT 1 FROM information_schema.STATISTICS s2
             WHERE s2.TABLE_SCHEMA = s.TABLE_SCHEMA
               AND s2.TABLE_NAME = s.TABLE_NAME
               AND s2.INDEX_NAME = s.INDEX_NAME
               AND s2.SEQ_IN_INDEX > 1
           )
       )
     ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`;
}

/**
 * Resolve backtick-escaped column list for ANALYZE TABLE ... UPDATE HISTOGRAM ON <cols>.
 */
export async function getTableColumnLists(
  adapter: MySQLAdapter,
  qualifiedTables: string[],
): Promise<Map<string, string>> {
  const bySchema = new Map<string, { fullName: string; bareName: string }[]>();
  for (const fullName of qualifiedTables) {
    const { schema, table: bareName } = parseQualifiedTable(fullName);
    const key = schema ?? "";
    const group = bySchema.get(key);
    if (group) {
      group.push({ fullName, bareName });
    } else {
      bySchema.set(key, [{ fullName, bareName }]);
    }
  }

  const colMap = new Map<string, string>();
  await Promise.all(
    Array.from(bySchema.entries()).map(async ([schemaKey, group]) => {
      const bareNames = group.map((g) => g.bareName);
      const placeholders = bareNames.map(() => "?").join(", ");
      const query = buildHistogramColumnsQuery(schemaKey !== "", placeholders);
      const args = schemaKey !== "" ? [schemaKey, ...bareNames] : bareNames;
      const res = await adapter.executeReadQuery(query, args);
      const colsByTable = new Map<string, string[]>();
      for (const row of res.rows ?? []) {
        const tbl = row["tableName"];
        const col = row["columnName"];
        if (typeof tbl === "string" && typeof col === "string" && col.length > 0) {
          const list = colsByTable.get(tbl.toLowerCase());
          const escaped = `\`${escapeIdentifier(col)}\``;
          if (list) list.push(escaped);
          else colsByTable.set(tbl.toLowerCase(), [escaped]);
        }
      }
      for (const item of group) {
        const cols = colsByTable.get(item.bareName.toLowerCase()) ?? [];
        if (cols.length === 0) {
          throw new ValidationError(
            `Cannot update histograms for '${item.fullName}': no columns found.`,
          );
        }
        colMap.set(item.fullName, cols.join(", "));
      }
    }),
  );
  return colMap;
}
