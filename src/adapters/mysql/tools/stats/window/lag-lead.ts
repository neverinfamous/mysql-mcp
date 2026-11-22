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
import { StatsLagLeadSchemaBase, StatsLagLeadSchema } from "./schemas.js";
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
// LAG / LEAD
// =============================================================================

export function createStatsLagLeadTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_lag_lead",
    title: "Stats Lag Lead",
    description:
      "Access data from previous (LAG) or next (LEAD) rows in an ordered set. Useful for comparisons, deltas, and change detection. Note: table, column, and orderBy are required.",
    group: "stats",
    inputSchema: StatsLagLeadSchemaBase,
    outputSchema: WindowFunctionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsLagLeadSchema.parse(params);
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
        const fnName = parsed.direction.toUpperCase();
        const queryParams: unknown[] = [];
        let defaultArg = "";
        if (parsed.defaultValue !== undefined) {
          defaultArg = ", ?";
          queryParams.push(parsed.defaultValue);
        }

        const escapedColumn = escapeQualifiedTable(parsed.column);
        const windowExpr = `${fnName}(${escapedColumn}, ${String(parsed.offset)}${defaultArg}) OVER(${partition} ORDER BY ${parsed.orderBy})`;
        const alias = parsed.asColumn ?? `${parsed.direction}_value`;

        const sql = `
          SELECT ${selectList(parsed.selectColumns, windowExpr, alias)}
          FROM ${tableRes.fullTableName}
          ${whereClause(parsed.where)}
          ORDER BY ${parsed.orderBy}
          LIMIT ${String(parsed.limit)} OFFSET ${String(parsed.paginationOffset)}
        `;

        const result =
          queryParams.length > 0
            ? await adapter.executeReadQuery(sql, queryParams)
            : await adapter.executeReadQuery(sql);
        const rows = result.rows ?? [];

        return withTokenEstimate({
          success: true,
          data: {
            direction: parsed.direction,
            offset: parsed.offset,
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
