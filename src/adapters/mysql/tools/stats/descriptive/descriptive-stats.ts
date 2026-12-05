import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { DescriptiveStatsOutputSchema } from "../../../schemas/stats.js";
import { assertNumericColumn } from "../numeric-column.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";
import { DescriptiveStatsSchemaBase, DescriptiveStatsSchema } from "./schemas.js";

function buildEmptyDescriptiveStats(column: string): unknown {
  return withTokenEstimate({
    success: true,
    data: {
      column,
      count: 0,
      mean: null,
      median: null,
      stddev: null,
      variance: null,
      min: null,
      max: null,
      range: null,
      sum: null,
    },
  });
}

async function handleDescriptiveStats(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, where } = DescriptiveStatsSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");
    validateWhereClause(where);

    const baseWhere = where ? `(${where}) AND ` : "";
    const whereClause = `WHERE ${baseWhere}\`${column}\` IS NOT NULL`;

    await Promise.all([
      adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`),
      assertNumericColumn(adapter, table, column),
    ]);

    const countResult = await adapter.executeReadQuery(
      `SELECT COUNT(*) as count FROM ${escapeQualifiedTable(table)} ${whereClause}`,
    );
    const totalCount = toFiniteNumber(countResult.rows?.[0]?.["count"]) ?? 0;

    if (totalCount === 0) {
      return buildEmptyDescriptiveStats(column);
    }

    const limit = 2 - (totalCount % 2);
    const offset = Math.floor((totalCount - 1) / 2);
    const medianQuery = `
      SELECT AVG(val) as median
      FROM (
          SELECT \`${column}\` as val
          FROM ${escapeQualifiedTable(table)}
          ${whereClause}
          ORDER BY \`${column}\`
          LIMIT ${String(limit)}
          OFFSET ${String(offset)}
      ) as median_calc
    `;
    const query = `
      SELECT
          COUNT(\`${column}\`) as count,
          AVG(\`${column}\`) as mean,
          STD(\`${column}\`) as stddev,
          VAR_POP(\`${column}\`) as variance,
          MIN(\`${column}\`) as min,
          MAX(\`${column}\`) as max,
          MAX(\`${column}\`) - MIN(\`${column}\`) as \`range\`,
          SUM(\`${column}\`) as sum
      FROM ${escapeQualifiedTable(table)}
      ${whereClause}
    `;

    const [statsResult, medianResult] = await Promise.all([
      adapter.executeReadQuery(query),
      adapter.executeReadQuery(medianQuery),
    ]);
    const stats = statsResult.rows?.[0];
    const medianRow = medianResult.rows?.[0];

    return withTokenEstimate({
      success: true,
      data: {
        column,
        count: toFiniteNumber(stats?.["count"]) ?? 0,
        mean: toFiniteNumber(stats?.["mean"]),
        median: toFiniteNumber(medianRow?.["median"]),
        stddev: toFiniteNumber(stats?.["stddev"]),
        variance: toFiniteNumber(stats?.["variance"]),
        min: toFiniteNumber(stats?.["min"]),
        max: toFiniteNumber(stats?.["max"]),
        range: toFiniteNumber(stats?.["range"]),
        sum: toFiniteNumber(stats?.["sum"]),
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Calculate descriptive statistics
 */
export function createDescriptiveStatsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_stats_descriptive",
    title: "MySQL Descriptive Statistics",
    description:
      "Calculate descriptive statistics (mean, median, stddev, min, max, count) for a numeric column.",
    group: "stats",
    inputSchema: DescriptiveStatsSchemaBase,
    outputSchema: DescriptiveStatsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleDescriptiveStats(adapter, params),
  };
}
