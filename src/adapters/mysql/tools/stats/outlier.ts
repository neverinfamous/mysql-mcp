/**
 * MySQL Statistics Tools - Outlier Detection
 *
 * Detect statistical outliers using IQR or Z-score methods.
 * 1 tool total.
 */

import { z } from "zod";
import { isRecord, toFiniteNumber } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { OutliersOutputSchema } from "../../schemas/stats.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { verifyNumericColumnOrResponse, resolveStatsTableAndColumns } from "./numeric-column.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  validateWhereClause,
  coerceStrictInt,
  coerceStrictNumber,
} from "../../../../utils/validators.js";

// =============================================================================
// Schemas
// =============================================================================

export const StatsOutliersSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z
    .string()
    .optional()
    .describe("Numeric column to check for outliers. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  method: z.unknown().optional().describe("Detection method to use (iqr or zscore)"),
  type: z.unknown().optional().describe("Alias for method"),
  threshold: z
    .unknown()
    .optional()
    .describe("Multiplier threshold (default: 1.5 for IQR, 3.0 for Z-score)"),
  multiplier: z.unknown().optional().describe("Alias for threshold"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to process (default: 10000)"),
  maxRows: z.unknown().optional().describe("Alias for limit"),
  max_rows: z.unknown().optional().describe("Alias for limit"),
  maxOutliers: z
    .unknown()
    .optional()
    .describe("Maximum number of outliers to return (default: 50)"),
  max_outliers: z.unknown().optional().describe("Alias for maxOutliers"),
});

export const StatsOutliersSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj: Record<string, unknown> = isRecord(val) ? { ...val } : {};
    const tableVal = obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"];
    const columnVal = obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"];
    const whereVal = obj["where"] ?? obj["filter"] ?? obj["condition"] ?? obj["sql"] ?? obj["query"];
    const methodVal = typeof (obj["method"] ?? obj["type"]) === "string"
      ? String(obj["method"] ?? obj["type"]).replace(/[-_]/g, "")
      : (obj["method"] ?? obj["type"]);
    const thresholdVal = coerceStrictNumber(obj["threshold"] ?? obj["multiplier"]);
    const limitVal = coerceStrictInt(obj["limit"] ?? obj["maxRows"] ?? obj["max_rows"]);
    const maxOutliersVal = coerceStrictInt(obj["maxOutliers"] ?? obj["max_outliers"]);
    for (const k of [
      "tableName", "name", "tbl", "table_name",
      "col", "columnName", "fieldName", "c",
      "filter", "condition", "sql", "query",
      "type", "multiplier", "maxRows", "max_rows", "max_outliers",
    ]) {
      Reflect.deleteProperty(obj, k);
    }
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    if (methodVal !== undefined) obj["method"] = methodVal;
    if (thresholdVal !== undefined) obj["threshold"] = thresholdVal;
    if (limitVal !== undefined) obj["limit"] = limitVal;
    if (maxOutliersVal !== undefined) obj["maxOutliers"] = maxOutliersVal;
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    method: z.enum(["iqr", "zscore"]).default("iqr"),
    threshold: z.number().min(0).max(1000).optional(),
    where: z.string().max(10_000).optional().refine(val => !val || !/^\s*SELECT\s/i.test(val), { message: "Do not pass a full SELECT query. Pass only the filter condition." }),
    limit: z.number().int().min(0).max(100000).default(10000),
    maxOutliers: z.number().int().min(0).max(1000).default(50),
  }).strict()
);

// =============================================================================
// Tool Definition
// =============================================================================

async function handleStatsOutliers(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsOutliersSchema.parse(params);
    const { database, table, column, method, limit, maxOutliers, where } = parsed;
    validateWhereClause(where);

    const resolved = resolveStatsTableAndColumns(table, database, [{ value: column }]);
    if (!resolved.ok) {
      return resolved.errorResponse;
    }
    const { dbPart, tblPart, fullTableName } = resolved;

    const colErr = await verifyNumericColumnOrResponse(adapter, tblPart, dbPart ?? null, column);
    if (colErr) return colErr;

    const whereClause = where ? `WHERE (${where})` : "";
    if (method === "zscore") {
      return withTokenEstimate(
        await detectZScoreOutliers(
          adapter,
          { table: fullTableName, column, whereClause },
          parsed.threshold ?? 3,
          limit,
          maxOutliers,
        ),
      );
    }

    const countRes = await adapter.executeReadQuery(
      `SELECT COUNT(\`${column}\`) AS cnt FROM ${fullTableName} ${whereClause}`,
    );
    const totalRows = toFiniteNumber(countRes.rows?.[0]?.["cnt"]) ?? 0;
    if (totalRows < 3) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        error: "Insufficient data to calculate outliers (minimum 3 rows required)",
      });
    }

    return withTokenEstimate(
      await detectIqrOutliers(
        adapter,
        { table: fullTableName, column, whereClause },
        parsed.threshold ?? 1.5,
        limit,
        maxOutliers,
        totalRows,
      ),
    );
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

/**
 * Outlier detection via IQR or Z-score
 */
export function createStatsOutliersTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_outliers",
    title: "Stats Outliers",
    description:
      "Detect statistical outliers in a numeric column using IQR (interquartile range) or Z-score method. IQR is robust against non-normal distributions.",
    group: "stats",
    inputSchema: StatsOutliersSchemaBase,
    outputSchema: OutliersOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleStatsOutliers(adapter, params),
  };
}

// =============================================================================
// Z-Score Detection
// =============================================================================

interface QueryParts {
  table: string;
  column: string;
  whereClause: string;
}

function buildOutlierPayload(
  method: "zscore" | "iqr",
  column: string,
  stats: Record<string, number>,
  totalRows: number,
  allOutliers: { value: number }[],
  maxOutliers: number,
): Record<string, unknown> {
  const truncated = allOutliers.length > maxOutliers;
  const outliers = truncated ? allOutliers.slice(0, maxOutliers) : allOutliers;
  const data: Record<string, unknown> = {
    method,
    column,
    stats,
    outlierCount: outliers.length,
    totalCount: totalRows,
    outliers,
  };
  if (truncated) {
    data["truncated"] = true;
    data["totalOutliers"] = allOutliers.length;
  }
  return { success: true, data };
}

function buildEmptyZScoreResult(column: string): Record<string, unknown> {
  return {
    success: true,
    data: {
      method: "zscore",
      column,
      outlierCount: 0,
      totalCount: 0,
      stats: { mean: 0, stdDev: 0, lowerBound: 0, upperBound: 0 },
      outliers: [],
    },
  };
}

async function detectZScoreOutliers(
  adapter: MySQLAdapter,
  parts: QueryParts,
  threshold: number,
  limit: number,
  maxOutliers: number,
): Promise<Record<string, unknown>> {
  const { table, column, whereClause } = parts;
  const statsSql = `
    SELECT
      AVG(\`${column}\`) AS mean,
      STDDEV_SAMP(\`${column}\`) AS stddev,
      COUNT(\`${column}\`) AS total_count
    FROM ${table}
    ${whereClause}
  `;
  const statsResult = await adapter.executeReadQuery(statsSql);
  const statsRowRaw: unknown = statsResult.rows?.[0];
  const statsRow = isRecord(statsRowRaw) ? statsRowRaw : undefined;

  const totalRows = toFiniteNumber(statsRow?.["total_count"]) ?? 0;
  if (totalRows < 3) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: "Insufficient data to calculate outliers (minimum 3 rows required)",
    };
  }

  if (statsRow?.["mean"] == null || statsRow["stddev"] == null) {
    return buildEmptyZScoreResult(column);
  }

  const mean = toFiniteNumber(statsRow["mean"]) ?? 0;
  const stdDev = toFiniteNumber(statsRow["stddev"]) ?? 0;
  if (stdDev === 0) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: `Column '${column}' has zero variance or contains non-numeric values. Z-score cannot be calculated.`,
    };
  }

  const lowerBound = mean - threshold * stdDev;
  const upperBound = mean + threshold * stdDev;
  const outlierSql = `
    SELECT \`${column}\` AS value
    FROM ${table}
    ${whereClause ? whereClause + " AND" : "WHERE"}
      (\`${column}\` < ${String(lowerBound)} OR \`${column}\` > ${String(upperBound)})
    ORDER BY ABS(\`${column}\` - ${String(mean)}) DESC
    LIMIT ${String(limit)}
  `;
  const outlierResult = await adapter.executeReadQuery(outlierSql);
  const allOutliers = (outlierResult.rows ?? []).map((row) => ({
    value: toFiniteNumber(isRecord(row) ? row["value"] : undefined) ?? 0,
  }));

  return buildOutlierPayload(
    "zscore",
    column,
    { mean, stdDev, lowerBound, upperBound },
    totalRows,
    allOutliers,
    maxOutliers,
  );
}

// =============================================================================
// IQR Detection
// =============================================================================

async function fetchQuartiles(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  iqrWhereClause: string,
  totalRows: number,
): Promise<{ q1: number; q3: number }> {
  const q1Rn = Math.floor(0.25 * (totalRows - 1)) + 1;
  const q3Rn = Math.floor(0.75 * (totalRows - 1)) + 1;
  const rnFilter = q1Rn === q3Rn ? String(q1Rn) : `${String(q1Rn)}, ${String(q3Rn)}`;
  const query = `
    WITH ordered AS (
      SELECT \`${column}\` AS value,
             ROW_NUMBER() OVER (ORDER BY \`${column}\`) AS rn
      FROM ${table}
      ${iqrWhereClause}
    )
    SELECT rn, value
    FROM ordered
    WHERE rn IN (${rnFilter})
  `;
  const result = await adapter.executeReadQuery(query);
  let q1 = 0;
  let q3 = 0;
  for (const row of result.rows ?? []) {
    const rn = toFiniteNumber(isRecord(row) ? row["rn"] : undefined);
    const val = toFiniteNumber(isRecord(row) ? row["value"] : undefined) ?? 0;
    if (rn === q1Rn) q1 = val;
    if (rn === q3Rn) q3 = val;
  }
  return { q1, q3 };
}

async function detectIqrOutliers(
  adapter: MySQLAdapter,
  parts: QueryParts,
  multiplier: number,
  limit: number,
  maxOutliers: number,
  totalRows: number,
): Promise<Record<string, unknown>> {
  const { table, column, whereClause } = parts;
  const iqrWhereClause = whereClause
    ? `${whereClause} AND \`${column}\` IS NOT NULL`
    : `WHERE \`${column}\` IS NOT NULL`;

  if (totalRows === 0) {
    return {
      success: true,
      data: {
        method: "iqr",
        column,
        outlierCount: 0,
        totalCount: 0,
        stats: { q1: 0, q3: 0, iqr: 0, lowerBound: 0, upperBound: 0 },
        outliers: [],
      },
    };
  }

  const { q1, q3 } = await fetchQuartiles(
    adapter,
    table,
    column,
    iqrWhereClause,
    totalRows,
  );

  if (Number.isNaN(q1) || Number.isNaN(q3)) {
    return {
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: `Column '${column}' contains non-numeric values which cannot be used for IQR outlier detection.`,
    };
  }

  const iqr = q3 - q1;
  const lowerBound = q1 - multiplier * iqr;
  const upperBound = q3 + multiplier * iqr;

  const outlierSql = `
    SELECT \`${column}\` AS value
    FROM ${table}
    ${iqrWhereClause} AND
      (\`${column}\` < ${String(lowerBound)} OR \`${column}\` > ${String(upperBound)})
    ORDER BY ABS(\`${column}\` - ${String((q1 + q3) / 2)}) DESC
    LIMIT ${String(limit)}
  `;
  const outlierResult = await adapter.executeReadQuery(outlierSql);
  const allOutliers = (outlierResult.rows ?? []).map((row) => ({
    value: toFiniteNumber(isRecord(row) ? row["value"] : undefined) ?? 0,
  }));

  const truncated = allOutliers.length > maxOutliers;
  const outliers = truncated ? allOutliers.slice(0, maxOutliers) : allOutliers;

  const data: Record<string, unknown> = {
    method: "iqr",
    column,
    stats: { q1, q3, iqr, lowerBound, upperBound },
    outlierCount: outliers.length,
    totalCount: totalRows,
    outliers,
  };
  if (truncated) {
    data["truncated"] = true;
    data["totalOutliers"] = allOutliers.length;
  }

  return { success: true, data };
}
