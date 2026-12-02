/**
 * MySQL Statistics Tools - Outlier Detection
 *
 * Detect statistical outliers using IQR or Z-score methods.
 * 1 tool total.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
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
import { READ_ONLY } from "../../../../utils/annotations.js";
import { validateIdentifier, validateWhereClause, parseQualifiedTable } from "../../../../utils/validators.js";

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

function preprocessStrictInt(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "" || !/^-?\d+$/.test(trimmed)) return Number.NaN;
    return Number(trimmed);
  }
  return Number.NaN;
}

function preprocessStrictFloat(val: unknown): unknown {
  if (val === undefined) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "" || !/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return Number.NaN;
    return Number(trimmed);
  }
  return Number.NaN;
}

export const StatsOutliersSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"],
      column: obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"],
      where: obj["where"] ?? obj["filter"] ?? obj["condition"] ?? obj["sql"] ?? obj["query"],
      method: typeof (obj["method"] ?? obj["type"]) === "string" ? String(obj["method"] ?? obj["type"]).replace(/[-_]/g, "") : (obj["method"] ?? obj["type"]),
      threshold: preprocessStrictFloat(obj["threshold"] ?? obj["multiplier"]),
      limit: preprocessStrictInt(obj["limit"] ?? obj["maxRows"] ?? obj["max_rows"]),
      maxOutliers: preprocessStrictInt(obj["maxOutliers"] ?? obj["max_outliers"]),
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    column: z.string().min(1, "column is required"),
    method: z.enum(["iqr", "zscore"]).default("iqr"),
    threshold: z.number().min(0).optional(),
    where: z.string().optional().refine(val => !val || !/^\s*SELECT\s/i.test(val), { message: "Do not pass a full SELECT query. Pass only the filter condition." }),
    limit: z.number().int().min(0).max(100000).default(10000),
    maxOutliers: z.number().int().min(0).max(1000).default(50),
  })
);

// =============================================================================
// Tool Definition
// =============================================================================

const NUMERIC_TYPES = [
  "tinyint", "smallint", "mediumint", "int", "integer", "bigint",
  "decimal", "numeric", "float", "double", "real", "bit", "year",
];

async function verifyOutlierColumn(
  adapter: MySQLAdapter,
  tblPart: string,
  dbPart: string | null,
  column: string,
): Promise<ReturnType<typeof withTokenEstimate> | null> {
  const tableCheckSql = `
    SELECT 1 
    FROM information_schema.TABLES 
    WHERE TABLE_NAME = ? 
    ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const tableRes = await adapter.executeQuery(tableCheckSql, dbPart ? [tblPart, dbPart] : [tblPart]);
  if (!tableRes.rows || tableRes.rows.length === 0) {
    return withTokenEstimate({ success: false, code: "TABLE_NOT_FOUND", category: "resource", recoverable: false, error: `Table '${tblPart}' not found` });
  }

  const typeCheckSql = `
    SELECT DATA_TYPE 
    FROM information_schema.COLUMNS 
    WHERE TABLE_NAME = ? 
    AND COLUMN_NAME = ?
    ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const typeRes = await adapter.executeQuery(typeCheckSql, dbPart ? [tblPart, column, dbPart] : [tblPart, column]);
  const firstRow = typeRes.rows && typeRes.rows.length > 0 ? typeRes.rows[0] : undefined;
  if (!firstRow) {
    return withTokenEstimate({ success: false, code: "COLUMN_NOT_FOUND", category: "resource", recoverable: false, error: `Column '${column}' not found in table '${tblPart}'` });
  }

  const dataType = String(firstRow["DATA_TYPE"]).toLowerCase();
  if (!NUMERIC_TYPES.includes(dataType)) {
    return withTokenEstimate({
      success: false,
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      error: `Column '${column}' is not numeric (type: ${dataType}). Statistical functions require numeric columns.`,
    });
  }
  return null;
}

async function handleStatsOutliers(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsOutliersSchema.parse(params);
    const { database, table, column, method, limit, maxOutliers, where } = parsed;
    if (database !== undefined) {
      validateIdentifier(database, "database");
    }
    validateWhereClause(where);

    if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(table)) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
      });
    }
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name",
      });
    }

    const parsedTable = parseQualifiedTable(table);
    if (database !== undefined && parsedTable.schema !== undefined && parsedTable.schema !== database) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false,
        error: `Schema mismatch: database '${database}' does not match table schema '${parsedTable.schema}'`,
      });
    }
    const dbPart = database ?? parsedTable.schema ?? null;
    const tblPart = parsedTable.table;
    const fullTableName = dbPart !== null ? `\`${dbPart}\`.\`${tblPart}\`` : `\`${tblPart}\``;

    const colErr = await verifyOutlierColumn(adapter, tblPart, dbPart, column);
    if (colErr) return colErr;

    const whereClause = where ? `WHERE (${where})` : "";
    const countRes = await adapter.executeQuery(`SELECT COUNT(\`${column}\`) AS cnt FROM ${fullTableName} ${whereClause}`);
    const totalRows = Number(countRes.rows?.[0]?.["cnt"] ?? 0);
    if (totalRows < 3) {
      return withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false,
        error: "Insufficient data to calculate outliers (minimum 3 rows required)",
      });
    }

    if (method === "zscore") {
      return withTokenEstimate(
        await detectZScoreOutliers(adapter, { table: fullTableName, column, whereClause }, parsed.threshold ?? 3, limit, maxOutliers),
      );
    }
    return withTokenEstimate(
      await detectIqrOutliers(adapter, { table: fullTableName, column, whereClause }, parsed.threshold ?? 1.5, limit, maxOutliers),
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

async function detectZScoreOutliers(
  adapter: MySQLAdapter,
  parts: QueryParts,
  threshold: number,
  limit: number,
  maxOutliers: number,
): Promise<Record<string, unknown>> {
  const { table, column, whereClause } = parts;

  // Get statistics
  const statsSql = `
    SELECT
      AVG(\`${column}\`) AS mean,
      STDDEV_SAMP(\`${column}\`) AS stddev,
      COUNT(\`${column}\`) AS total_count
    FROM ${table}
    ${whereClause}
  `;
  const statsResult = await adapter.executeQuery(statsSql);
  const statsRowRaw: unknown = statsResult.rows?.[0];
  const statsRow = isRecord(statsRowRaw) ? statsRowRaw : undefined;

  if (statsRow?.["mean"] == null || statsRow["stddev"] == null) {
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

  const mean = Number(statsRow["mean"]);
  const stdDev = Number(statsRow["stddev"]);
  const totalRows = Number(statsRow["total_count"]);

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

  // Find outliers — values outside threshold standard deviations
  const outlierSql = `
    SELECT \`${column}\` AS value
    FROM ${table}
    ${whereClause ? whereClause + " AND" : "WHERE"}
      ABS((\`${column}\` - ${String(mean)}) / ${String(stdDev)}) > ${String(threshold)}
    ORDER BY ABS(\`${column}\` - ${String(mean)}) DESC
    LIMIT ${String(limit)}
  `;

  const outlierResult = await adapter.executeQuery(outlierSql);
  const allOutliers = (outlierResult.rows ?? []).map((row) => ({
    value: Number(isRecord(row) ? row["value"] : undefined),
  }));

  const truncated = allOutliers.length > maxOutliers;
  const outliers = truncated ? allOutliers.slice(0, maxOutliers) : allOutliers;

  const data: Record<string, unknown> = {
    method: "zscore",
    column,
    stats: { mean, stdDev, lowerBound, upperBound },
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

// =============================================================================
// IQR Detection
// =============================================================================

async function fetchPercentileValue(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  iqrWhereClause: string,
  totalRows: number,
  p: number,
): Promise<number> {
  const offset = Math.floor((p / 100) * (totalRows - 1));
  const query = `
    SELECT \`${column}\` as value
    FROM ${table}
    ${iqrWhereClause}
    ORDER BY \`${column}\`
    LIMIT 1 OFFSET ${String(offset)}
  `;
  const result = await adapter.executeQuery(query);
  return Number(result.rows?.[0]?.["value"] ?? 0);
}

async function detectIqrOutliers(
  adapter: MySQLAdapter,
  parts: QueryParts,
  multiplier: number,
  limit: number,
  maxOutliers: number,
): Promise<Record<string, unknown>> {
  const { table, column, whereClause } = parts;
  const iqrWhereClause = whereClause
    ? `${whereClause} AND \`${column}\` IS NOT NULL`
    : `WHERE \`${column}\` IS NOT NULL`;

  const countResult = await adapter.executeQuery(
    `SELECT COUNT(\`${column}\`) AS total_count FROM ${table} ${iqrWhereClause}`,
  );
  const countRow: unknown = countResult.rows?.[0];
  const totalRows = Number((isRecord(countRow) ? countRow["total_count"] : undefined) ?? 0);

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

  const q1 = await fetchPercentileValue(adapter, table, column, iqrWhereClause, totalRows, 25);
  const q3 = await fetchPercentileValue(adapter, table, column, iqrWhereClause, totalRows, 75);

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
  const outlierResult = await adapter.executeQuery(outlierSql);
  const allOutliers = (outlierResult.rows ?? []).map((row) => ({
    value: Number(isRecord(row) ? row["value"] : undefined),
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
