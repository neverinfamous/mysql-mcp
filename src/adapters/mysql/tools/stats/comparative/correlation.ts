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
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { CorrelationOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { CorrelationSchemaBase, CorrelationSchema } from "./schemas.js";

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed !== "") {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

function interpretCorrelation(correlation: number | null): string {
  if (correlation === null) return "N/A";
  const absCorr = Math.abs(correlation);
  if (absCorr >= 0.9) return "Very strong";
  if (absCorr >= 0.7) return "Strong";
  if (absCorr >= 0.5) return "Moderate";
  if (absCorr >= 0.3) return "Weak";
  return "Very weak / No correlation";
}

async function handleCorrelation(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column1, column2, where } = CorrelationSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column1, "column");
    validateIdentifier(column2, "column");
    validateWhereClause(where);

    const whereClause = where
      ? `WHERE (${where}) AND \`${column1}\` IS NOT NULL AND \`${column2}\` IS NOT NULL`
      : `WHERE \`${column1}\` IS NOT NULL AND \`${column2}\` IS NOT NULL`;

    await adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`);
    await assertNumericColumns(adapter, table, [column1, column2], "correlation");

    const query = `
      SELECT
          (COUNT(*) * SUM(\`${column1}\` * \`${column2}\`) - SUM(\`${column1}\`) * SUM(\`${column2}\`)) /
          (SQRT(COUNT(*) * SUM(\`${column1}\` * \`${column1}\`) - SUM(\`${column1}\`) * SUM(\`${column1}\`)) *
           SQRT(COUNT(*) * SUM(\`${column2}\` * \`${column2}\`) - SUM(\`${column2}\`) * SUM(\`${column2}\`)))
          as correlation,
          COUNT(*) as sample_size,
          AVG(\`${column1}\`) as mean_x,
          AVG(\`${column2}\`) as mean_y,
          STD(\`${column1}\`) as std_x,
          STD(\`${column2}\`) as std_y
      FROM ${escapeQualifiedTable(table)}
      ${whereClause}
    `;

    const result = await adapter.executeReadQuery(query);
    const stats = result.rows?.[0];
    const correlation = toFiniteNumber(stats?.["correlation"]);

    return withTokenEstimate({
      success: true,
      data: {
        column1,
        column2,
        correlation,
        interpretation: interpretCorrelation(correlation),
        sampleSize: toFiniteNumber(stats?.["sample_size"]) ?? 0,
        column1Stats: {
          mean: toFiniteNumber(stats?.["mean_x"]),
          stddev: toFiniteNumber(stats?.["std_x"]),
        },
        column2Stats: {
          mean: toFiniteNumber(stats?.["mean_y"]),
          stddev: toFiniteNumber(stats?.["std_y"]),
        },
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Calculate correlation coefficient
 */
export function createCorrelationTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_correlation",
    title: "MySQL Correlation",
    description:
      "Calculate Pearson correlation coefficient between two numeric columns.",
    group: "stats",
    inputSchema: CorrelationSchemaBase,
    outputSchema: CorrelationOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleCorrelation(adapter, params),
  };
}
