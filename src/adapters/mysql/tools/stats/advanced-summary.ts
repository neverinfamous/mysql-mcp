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
import { validateWhereClause, escapeIdentifier } from "../../../../utils/validators.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { resolveStatsTableAndColumns } from "./numeric-column.js";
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

async function handleStatsSummary(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsSummarySchema.parse(params);
    const { database, table, where } = parsed;
    validateWhereClause(where);
    const whereClause = where ? `WHERE (${where})` : "";

    if (parsed.columns?.length === 0) {
      return withTokenEstimate({ success: true, data: { table, summaries: [] } });
    }
    const resolved = resolveStatsTableAndColumns(
      table,
      database,
      (parsed.columns ?? []).map((c) => ({ value: c })),
    );
    if (!resolved.ok) {
      return resolved.errorResponse;
    }
    const { dbPart, tblPart, fullTableName } = resolved;

    let targetColumns: string[];
    if (parsed.columns && parsed.columns.length > 0) {
      targetColumns = await resolveNumericColumns(
        adapter,
        dbPart,
        tblPart,
        parsed.columns,
      );
    } else {
      [, targetColumns] = await Promise.all([
        adapter.executeReadQuery(`SELECT 1 FROM ${fullTableName} LIMIT 1`),
        resolveNumericColumns(adapter, dbPart, tblPart, parsed.columns),
      ]);
    }
    if (targetColumns.length === 0) {
      return withTokenEstimate({ success: true, data: { table, summaries: [] } });
    }

    const selectParts = targetColumns.flatMap((col) => {
      const safeCol = escapeIdentifier(col);
      return [
        `COUNT(\`${safeCol}\`) AS \`${safeCol}_count\``,
        `AVG(\`${safeCol}\`) AS \`${safeCol}_avg\``,
        `MIN(\`${safeCol}\`) AS \`${safeCol}_min\``,
        `MAX(\`${safeCol}\`) AS \`${safeCol}_max\``,
        `STDDEV_SAMP(\`${safeCol}\`) AS \`${safeCol}_stddev\``,
      ];
    });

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
    count: toFiniteNumber(row[`${col}_count`]) ?? 0,
    avg: toFiniteNumber(row[`${col}_avg`]),
    min: toFiniteNumber(row[`${col}_min`]),
    max: toFiniteNumber(row[`${col}_max`]),
    stddev: toFiniteNumber(row[`${col}_stddev`]),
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
