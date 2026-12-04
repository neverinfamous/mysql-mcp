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
import { ValidationError } from "../../../../../types/index.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, parseQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { DescriptiveStatsSchemaBase, DescriptiveStatsSchema } from "./schemas.js";

const NUMERIC_TYPES = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
  "decimal",
  "numeric",
  "float",
  "double",
]);

async function assertNumericColumn(
  adapter: MySQLAdapter,
  table: string,
  column: string,
): Promise<void> {
  const { schema, table: parsedTableName } = parseQualifiedTable(table);
  const colCheck = await adapter.executeReadQuery(
    `SELECT DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ${schema ? "?" : "DATABASE()"} AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    schema ? [schema, parsedTableName, column] : [parsedTableName, column],
  );
  const dataTypeVal = colCheck.rows?.[0]?.["DATA_TYPE"];
  const dataType =
    typeof dataTypeVal === "string" ? dataTypeVal.toLowerCase() : "";
  if (!colCheck.rows || colCheck.rows.length === 0) {
    throw new ValidationError(
      `Column '${column}' not found on table ${escapeQualifiedTable(table)}`,
    );
  }
  if (!NUMERIC_TYPES.has(dataType)) {
    throw new ValidationError(
      `Column type mismatch: '${column}' is not a numeric column (type: ${dataType})`,
    );
  }
}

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

    await adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`);
    await assertNumericColumn(adapter, table, column);

    const countResult = await adapter.executeReadQuery(
      `SELECT COUNT(*) as count FROM ${escapeQualifiedTable(table)} ${whereClause}`,
    );
    const totalCount = Number(countResult.rows?.[0]?.["count"] ?? 0);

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
        count: Number(stats?.["count"] ?? 0),
        mean: stats?.["mean"] != null ? Number(stats?.["mean"]) : null,
        median: medianRow?.["median"] != null ? Number(medianRow?.["median"]) : null,
        stddev: stats?.["stddev"] != null ? Number(stats?.["stddev"]) : null,
        variance: stats?.["variance"] != null ? Number(stats?.["variance"]) : null,
        min: stats?.["min"] != null ? Number(stats?.["min"]) : null,
        max: stats?.["max"] != null ? Number(stats?.["max"]) : null,
        range: stats?.["range"] != null ? Number(stats?.["range"]) : null,
        sum: stats?.["sum"] != null ? Number(stats?.["sum"]) : null,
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
