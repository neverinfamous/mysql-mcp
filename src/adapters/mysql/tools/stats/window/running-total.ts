import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import { WindowFunctionOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { StatsRunningTotalSchemaBase, StatsRunningTotalSchema } from "./schemas.js";
import {
  partitionClause,
  resolveWindowTable,
  selectList,
  validateWindowClauses,
  whereClause,
} from "./helpers.js";
import {
  escapeQualifiedTable,
  parseQualifiedTable,
  validateQualifiedIdentifier,
} from "../../../../../utils/validators.js";

// =============================================================================
// RUNNING TOTAL
// =============================================================================

export function createStatsRunningTotalTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_stats_running_total",
    title: "Stats Running Total",
    description:
      "Calculate cumulative running total (SUM OVER) for a numeric column. Use partitionBy to reset total per group. Note: table, column, and orderBy are required.",
    group: "stats",
    inputSchema: StatsRunningTotalSchemaBase,
    outputSchema: WindowFunctionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsRunningTotalSchema.parse(params);
        const tableRes = resolveWindowTable(parsed.table, parsed.database);
        if (!tableRes.ok) {
          return tableRes.errorResponse;
        }

        const cleanColumn = parseQualifiedTable(parsed.column);
        const columnToValidate = cleanColumn.schema ? `${cleanColumn.schema}.${cleanColumn.table}` : cleanColumn.table;
        try {
          validateQualifiedIdentifier(columnToValidate, "column");
        } catch (e: unknown) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: e instanceof Error ? e.message : "Invalid column name",
          });
        }

        validateWindowClauses(parsed.where, parsed.orderBy, parsed.partitionBy);

        const partition = partitionClause(parsed.partitionBy);
        const escapedColumn = escapeQualifiedTable(parsed.column);
        const windowExpr = `SUM(${escapedColumn}) OVER(${partition} ORDER BY ${parsed.orderBy} ROWS UNBOUNDED PRECEDING)`;

        const sql = `
          SELECT ${selectList(parsed.selectColumns, windowExpr, parsed.asColumn)}
          FROM ${tableRes.fullTableName}
          ${whereClause(parsed.where)}
          ORDER BY ${parsed.orderBy}
          LIMIT ${String(parsed.limit)} OFFSET ${String(parsed.offset)}
        `;

        const result = await adapter.executeReadQuery(sql);
        const rows = result.rows ?? [];

        return withTokenEstimate({
          success: true,
          data: {
            valueColumn: parsed.column,
            rowCount: rows.length,
            rows,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
