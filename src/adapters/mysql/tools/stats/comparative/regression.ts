import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { assertNumericColumns } from "../numeric-column.js";
import { ValidationError } from "../../../../../types/index.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";
import { RegressionOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { RegressionSchemaBase, RegressionSchema } from "./schemas.js";

function computeRegressionMetrics(
  stats: Record<string, unknown>,
  n: number,
): {
  slope: number | null;
  intercept: number | null;
  rSquared: number | null;
  equation: string | null;
  interpretation: string;
} {
  const sumX = toFiniteNumber(stats["sum_x"]);
  const sumY = toFiniteNumber(stats["sum_y"]);
  const sumXY = toFiniteNumber(stats["sum_xy"]);
  const sumX2 = toFiniteNumber(stats["sum_x2"]);
  const sumY2 = toFiniteNumber(stats["sum_y2"]);
  if (
    sumX === null ||
    sumY === null ||
    sumXY === null ||
    sumX2 === null ||
    sumY2 === null
  ) {
    throw new ValidationError(
      "Insufficient data points for regression (need at least 2)",
    );
  }

  const slope = (n * sumXY - sumX * sumY) / (n * sumX2 - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  const ssTotal = sumY2 - (sumY * sumY) / n;
  const ssResidual = sumY2 - intercept * sumY - slope * sumXY;
  const rSquared = ssTotal > 0 ? 1 - ssResidual / ssTotal : 0;

  return {
    slope: !Number.isFinite(slope) ? null : slope,
    intercept: !Number.isFinite(intercept) ? null : intercept,
    rSquared: !Number.isFinite(rSquared) ? null : rSquared,
    equation:
      !Number.isFinite(slope) || !Number.isFinite(intercept)
        ? null
        : `y = ${slope.toFixed(4)}x + ${intercept.toFixed(4)}`,
    interpretation:
      rSquared >= 0.7 ? "Good fit" : rSquared >= 0.5 ? "Moderate fit" : "Poor fit",
  };
}

async function handleRegression(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, xColumn, yColumn, where } = RegressionSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(xColumn, "column");
    validateIdentifier(yColumn, "column");
    validateWhereClause(where);

    const whereClause = where
      ? `WHERE (${where}) AND \`${xColumn}\` IS NOT NULL AND \`${yColumn}\` IS NOT NULL`
      : `WHERE \`${xColumn}\` IS NOT NULL AND \`${yColumn}\` IS NOT NULL`;
    await Promise.all([
      adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`),
      assertNumericColumns(adapter, table, [xColumn, yColumn], "regression"),
    ]);

    const statsQuery = `
      SELECT
          COUNT(*) as n,
          AVG(\`${xColumn}\`) as avg_x,
          AVG(\`${yColumn}\`) as avg_y,
          SUM(\`${xColumn}\` * \`${xColumn}\`) as sum_x2,
          SUM(\`${yColumn}\` * \`${yColumn}\`) as sum_y2,
          SUM(\`${xColumn}\` * \`${yColumn}\`) as sum_xy,
          SUM(\`${xColumn}\`) as sum_x,
          SUM(\`${yColumn}\`) as sum_y
      FROM ${escapeQualifiedTable(table)}
      ${whereClause}
    `;

    const result = await adapter.executeReadQuery(statsQuery);
    const stats = result.rows?.[0];
    const n = toFiniteNumber(stats?.["n"]) ?? 0;

    if (!stats || n < 2) {
      throw new ValidationError(
        "Insufficient data points for regression (need at least 2)",
      );
    }

    const metrics = computeRegressionMetrics(stats, n);
    return withTokenEstimate({
      success: true,
      data: {
        xColumn,
        yColumn,
        sampleSize: n,
        ...metrics,
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Linear regression analysis
 */
export function createRegressionTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_regression",
    title: "MySQL Linear Regression",
    description:
      "Perform simple linear regression analysis (y = mx + b) between two columns.",
    group: "stats",
    inputSchema: RegressionSchemaBase,
    outputSchema: RegressionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleRegression(adapter, params),
  };
}
