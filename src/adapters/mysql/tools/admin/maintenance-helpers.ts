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
  const results = await Promise.all(
    tables.map(async (t) => {
      const { schema, table: tableName } = parseQualifiedTable(t);
      const query =
        schema !== undefined
          ? "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?"
          : "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?";
      const args = schema !== undefined ? [schema, tableName] : [tableName];
      const res = await adapter.executeReadQuery(query, args);
      return { table: t, found: (res.rows ?? []).length > 0 };
    }),
  );

  const foundTables = new Set(
    results.filter((r) => r.found).map((r) => r.table),
  );
  const notFound = results.filter((r) => !r.found).map((r) => r.table);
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
      suggestion: undefined,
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
      suggestion: undefined,
      recoverable: false,
      details: { results: rows },
    });
  }
  return withTokenEstimate({
    success: true,
    data: { results: rows, rowCount: rows.length },
  });
}

/**
 * Resolve backtick-escaped column list for ANALYZE TABLE ... UPDATE HISTOGRAM ON <cols>.
 */
export async function getTableColumnList(
  adapter: MySQLAdapter,
  qualifiedTable: string,
): Promise<string> {
  const { schema, table: tableName } = parseQualifiedTable(qualifiedTable);
  const res = await adapter.executeReadQuery(
    `SELECT COLUMN_NAME AS columnName
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = COALESCE(?, DATABASE()) AND TABLE_NAME = ?
     ORDER BY ORDINAL_POSITION`,
    [schema ?? null, tableName],
  );
  const cols = (res.rows ?? [])
    .map((r) => r["columnName"])
    .filter((c): c is string => typeof c === "string" && c.length > 0);
  if (cols.length === 0) {
    throw new ValidationError(
      `Cannot update histograms for '${qualifiedTable}': no columns found.`,
    );
  }
  return cols.map((c) => `\`${escapeIdentifier(c)}\``).join(", ");
}
