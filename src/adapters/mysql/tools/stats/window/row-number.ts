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
import { StatsRowNumberSchemaBase, StatsRowNumberSchema } from "./schemas.js";
import {
  partitionClause,
  resolveWindowTable,
  selectList,
  validateWindowClauses,
  whereClause,
} from "./helpers.js";

// =============================================================================
// ROW_NUMBER
// =============================================================================

export function createStatsRowNumberTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_stats_row_number",
    title: "Stats Row Number",
    description:
      "Assign sequential row numbers within an ordered result set. Use partitionBy to restart numbering per group.",
    group: "stats",
    inputSchema: StatsRowNumberSchemaBase,
    outputSchema: WindowFunctionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsRowNumberSchema.parse(params);
        const tableRes = resolveWindowTable(parsed.table, parsed.database);
        if (!tableRes.ok) {
          return tableRes.errorResponse;
        }

        validateWindowClauses(parsed.where, parsed.orderBy, parsed.partitionBy);

        const partition = partitionClause(parsed.partitionBy);
        // MySQL 8.0+ syntax
        const windowExpr = `ROW_NUMBER() OVER(${partition} ORDER BY ${parsed.orderBy})`;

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
