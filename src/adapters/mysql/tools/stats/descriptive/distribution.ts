import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ValidationError } from "../../../../../types/index.js";
import { validateQualifiedIdentifier, validateIdentifier, escapeQualifiedTable, parseQualifiedTable, validateWhereClause } from "../../../../../utils/validators.js";
import { DistributionOutputSchema } from "../../../schemas/stats.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { DistributionSchemaBase, DistributionSchema } from "./schemas.js";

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

function buildEdgeDistribution(
  column: string,
  minVal: number,
  maxVal: number,
  totalCount: number,
): unknown {
  if (totalCount === 0) {
    return withTokenEstimate({
      success: true,
      data: {
        column,
        distribution: [],
        bucketCount: 0,
        bucketSize: 0,
        minValue: 0,
        maxValue: 0,
      },
    });
  }
  return withTokenEstimate({
    success: true,
    data: {
      column,
      distribution: [
        {
          bucket: 0,
          rangeStart: minVal,
          rangeEnd: maxVal,
          count: totalCount,
          bucketMin: minVal,
          bucketMax: maxVal,
        },
      ],
      bucketCount: 1,
      minValue: minVal,
      maxValue: maxVal,
    },
  });
}

async function handleDistribution(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, buckets, where } = DistributionSchema.parse(params);
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");
    validateWhereClause(where);
    if (buckets < 1) {
      throw new ValidationError("buckets must be at least 1");
    }

    const whereClause = where
      ? `WHERE (${where}) AND \`${column}\` IS NOT NULL`
      : `WHERE \`${column}\` IS NOT NULL`;

    await adapter.executeReadQuery(`SELECT 1 FROM ${escapeQualifiedTable(table)} LIMIT 1`);
    await assertNumericColumn(adapter, table, column);

    const rangeResult = await adapter.executeReadQuery(
      `SELECT MIN(\`${column}\`) as min_val, MAX(\`${column}\`) as max_val, COUNT(*) as total_count FROM ${escapeQualifiedTable(table)} ${whereClause}`,
    );
    const rangeRow = rangeResult.rows?.[0];
    const minVal = Number(rangeRow?.["min_val"]) || 0;
    const maxVal = Number(rangeRow?.["max_val"]) || 0;
    const totalCount = Number(rangeRow?.["total_count"]) || 0;

    if (totalCount === 0 || minVal === maxVal) {
      return buildEdgeDistribution(column, minVal, maxVal, totalCount);
    }

    const bucketSize = (maxVal - minVal) / buckets;
    const query = `
      SELECT
          LEAST(FLOOR((\`${column}\` - ${String(minVal)}) / ${String(bucketSize)}), ${String(buckets - 1)}) as bucket,
          COUNT(*) as count,
          MIN(\`${column}\`) as bucket_min,
          MAX(\`${column}\`) as bucket_max
      FROM ${escapeQualifiedTable(table)}
      ${whereClause}
      GROUP BY bucket
      ORDER BY bucket
    `;
    const result = await adapter.executeReadQuery(query);
    const distribution = (result.rows ?? []).map((row) => {
      const bucketNum = Number(row["bucket"]) || 0;
      return {
        bucket: bucketNum,
        rangeStart: minVal + bucketNum * bucketSize,
        rangeEnd: minVal + (bucketNum + 1) * bucketSize,
        count: Number(row["count"]),
        bucketMin: row["bucket_min"],
        bucketMax: row["bucket_max"],
      };
    });

    return withTokenEstimate({
      success: true,
      data: {
        column,
        distribution,
        bucketCount: buckets,
        bucketSize,
        minValue: minVal,
        maxValue: maxVal,
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Analyze data distribution
 */
export function createDistributionTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_distribution",
    title: "MySQL Distribution Analysis",
    description:
      "Analyze the distribution of values in a column with histogram buckets.",
    group: "stats",
    inputSchema: DistributionSchemaBase,
    outputSchema: DistributionOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleDistribution(adapter, params),
  };
}
