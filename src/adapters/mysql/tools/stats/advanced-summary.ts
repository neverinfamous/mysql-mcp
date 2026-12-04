/**
 * MySQL Statistics Tools - Multi-Column Summary
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { SummaryOutputSchema } from "../../schemas/stats.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { validateWhereClause, parseQualifiedTable } from "../../../../utils/validators.js";
import {
  NUMERIC_TYPES,
  StatsSummarySchemaBase,
  StatsSummarySchema,
} from "./advanced-schemas.js";

// =============================================================================
// SUMMARY STATISTICS
// =============================================================================

async function resolveNumericColumns(
  adapter: MySQLAdapter,
  database: string | undefined,
  table: string,
  explicitColumns: string[] | undefined,
): Promise<string[]> {
  if (explicitColumns !== undefined) {
    return explicitColumns;
  }
  const dbParam = database ? database : table.includes(".") ? table.split(".")[0] : null;
  const tblParam = database ? table : table.includes(".") ? table.split(".")[1] : table;
  const colQuery = `
    SELECT COLUMN_NAME, DATA_TYPE
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ${dbParam != null ? "?" : "DATABASE()"}
      AND TABLE_NAME = ?
    ORDER BY ORDINAL_POSITION
  `;
  const colResult = await adapter.executeReadQuery(
    colQuery,
    dbParam != null ? [dbParam, tblParam] : [tblParam],
  );
  return (colResult.rows ?? [])
    .map((row) => ({
      COLUMN_NAME: String(row["COLUMN_NAME"]),
      DATA_TYPE: String(row["DATA_TYPE"]),
    }))
    .filter((row) => NUMERIC_TYPES.has(row.DATA_TYPE.toLowerCase()))
    .map((row) => row.COLUMN_NAME);
}

function validateSummaryIdentifiers(
  database: string | undefined,
  table: string,
  columns: string[] | undefined,
): { ok: true } | { ok: false; response: unknown } {
  if (database && !/^[a-zA-Z0-9_]{1,64}$/.test(database)) {
    return {
      ok: false,
      response: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid database name",
      }),
    };
  }
  if (!/^[a-zA-Z0-9_]{1,64}(\.[a-zA-Z0-9_]{1,64})?$/.test(table)) {
    return {
      ok: false,
      response: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
      }),
    };
  }
  if (columns !== undefined) {
    if (columns.length === 0) {
      return { ok: false, response: withTokenEstimate({ success: true, data: { table, summaries: [] } }) };
    }
    for (const c of columns) {
      if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(c)) {
        return {
          ok: false,
          response: withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: `Invalid column name in columns: ${c}`,
          }),
        };
      }
    }
  }
  return { ok: true };
}

async function handleStatsSummary(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsSummarySchema.parse(params);
    const { database, table, where } = parsed;
    validateWhereClause(where);
    const whereClause = where ? `WHERE (${where})` : "";

    const idCheck = validateSummaryIdentifiers(database, table, parsed.columns);
    if (!idCheck.ok) {
      return idCheck.response;
    }

    const parsedTable = parseQualifiedTable(table);
    if (
      database !== undefined &&
      database !== "" &&
      parsedTable.schema !== undefined &&
      parsedTable.schema !== database
    ) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false,
        error: `Schema mismatch: database '${database}' does not match table schema '${parsedTable.schema}'`,
      });
    }
    const dbPart =
      database !== undefined && database !== "" ? database : parsedTable.schema;
    const tblPart = parsedTable.table;
    const fullTableName = dbPart !== undefined && dbPart !== ""
      ? `\`${dbPart}\`.\`${tblPart}\``
      : `\`${tblPart}\``;

    await adapter.executeReadQuery(`SELECT 1 FROM ${fullTableName} LIMIT 1`);
    const targetColumns = await resolveNumericColumns(
      adapter,
      dbPart,
      tblPart,
      parsed.columns,
    );
    if (targetColumns.length === 0) {
      return withTokenEstimate({ success: true, data: { table, summaries: [] } });
    }

    const selectParts = targetColumns.flatMap((col) => [
      `COUNT(\`${col}\`) AS \`${col}_count\``,
      `AVG(\`${col}\`) AS \`${col}_avg\``,
      `MIN(\`${col}\`) AS \`${col}_min\``,
      `MAX(\`${col}\`) AS \`${col}_max\``,
      `STDDEV_SAMP(\`${col}\`) AS \`${col}_stddev\``,
    ]);

    const result = await adapter.executeReadQuery(
      `SELECT ${selectParts.join(",\n            ")} FROM ${fullTableName} ${whereClause}`,
    );
    const row = result.rows?.[0];
    const summaries = targetColumns.map((col) => buildColumnSummary(col, row));

    return withTokenEstimate({ success: true, data: { table, summaries } });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

function buildColumnSummary(
  col: string,
  row: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!row) {
    return { column: col, error: "No data returned" };
  }
  return {
    column: col,
    count: Number(row[`${col}_count`] ?? 0),
    avg: row[`${col}_avg`] !== null ? Number(row[`${col}_avg`]) : null,
    min: row[`${col}_min`] !== null ? Number(row[`${col}_min`]) : null,
    max: row[`${col}_max`] !== null ? Number(row[`${col}_max`]) : null,
    stddev: row[`${col}_stddev`] !== null ? Number(row[`${col}_stddev`]) : null,
  };
}

export function createStatsSummaryTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_summary",
    title: "Stats Summary",
    description:
      "Get summary statistics (count, avg, min, max, stddev) for multiple numeric columns. Defaults to all numeric columns if none specified.",
    group: "stats",
    inputSchema: StatsSummarySchemaBase,
    outputSchema: SummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleStatsSummary(adapter, params),
  };
}
