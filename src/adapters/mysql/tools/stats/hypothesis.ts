/**
 * MySQL Statistics Tools - Hypothesis Testing
 *
 * Perform one-sample t-test or z-test against a hypothesized mean.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { calculateTTestPValue, calculateZTestPValue } from "./math-utils.js";
import { TTestOutputSchema } from "../../schemas/stats.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  validateIdentifier,
  validateWhereClause,
  coerceStrictNumber,
  parseQualifiedTable,
} from "../../../../utils/validators.js";

// =============================================================================
// Schemas
// =============================================================================

export const StatsHypothesisSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to test"),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  testType: z.unknown().optional().describe("Type of test to perform"),
  test_type: z.unknown().optional().describe("Alias for testType"),
  type: z.unknown().optional().describe("Alias for testType"),
  hypothesizedMean: z.unknown().optional().describe("Null hypothesis mean to test against"),
  hypothesized_mean: z.unknown().optional().describe("Alias for hypothesizedMean"),
  mean: z.unknown().optional().describe("Alias for hypothesizedMean"),
  populationStdDev: z.unknown().optional().describe("Known population standard deviation (for z-test)"),
  population_stddev: z.unknown().optional().describe("Alias for populationStdDev"),
  stddev: z.unknown().optional().describe("Alias for populationStdDev"),
  groupBy: z.string().optional().describe("Column to group results by (for multiple one-sample tests)"),
  group_by: z.string().optional().describe("Alias for groupBy"),
  groupColumn: z.string().optional().describe("Column containing the two groups (for two-sample test)"),
  group_column: z.string().optional().describe("Alias for groupColumn"),
  group1: z.unknown().optional().describe("First group value"),
  group_1: z.unknown().optional().describe("Alias for group1"),
  group2: z.unknown().optional().describe("Second group value"),
  group_2: z.unknown().optional().describe("Alias for group2"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsHypothesisSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"],
      column: obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"],
      where: obj["where"] ?? obj["filter"] ?? obj["condition"] ?? obj["sql"] ?? obj["query"],
      testType: typeof (obj["testType"] ?? obj["test_type"] ?? obj["type"]) === "string" ? String(obj["testType"] ?? obj["test_type"] ?? obj["type"]).replace(/-/g, "_") : (obj["testType"] ?? obj["test_type"] ?? obj["type"]),
      hypothesizedMean: obj["hypothesizedMean"] ?? obj["hypothesized_mean"] ?? obj["mean"],
      populationStdDev: obj["populationStdDev"] ?? obj["population_stddev"] ?? obj["stddev"],
      groupBy: obj["groupBy"] ?? obj["group_by"],
      groupColumn: obj["groupColumn"] ?? obj["group_column"],
      group1: obj["group1"] ?? obj["group_1"],
      group2: obj["group2"] ?? obj["group_2"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    column: z.string().min(1, "column is required"),
    testType: z.enum(["t_test", "z_test"]).default("t_test"),
    hypothesizedMean: z.preprocess(coerceStrictNumber, z.number()).default(0),
    populationStdDev: z
      .preprocess(coerceStrictNumber, z.number().gt(0, "populationStdDev must be greater than 0"))
      .optional(),
    groupBy: z.string().optional(),
    groupColumn: z.string().optional(),
    group1: z.union([z.string(), z.number()]).optional(),
    group2: z.union([z.string(), z.number()]).optional(),
    where: z.string().optional().refine(val => !val || !/^\s*SELECT\s/i.test(val), { message: "Do not pass a full SELECT query. Pass only the filter condition." }),
  })
);

// =============================================================================
// Tool Definition
// =============================================================================

function formatPValueInterpretation(pValueRounded: number): string {
  if (pValueRounded < 0.001) return "Highly significant (p < 0.001): Strong evidence against the null hypothesis";
  if (pValueRounded < 0.01) return "Very significant (p < 0.01): Strong evidence against the null hypothesis";
  if (pValueRounded < 0.05) return "Significant (p < 0.05): Evidence against the null hypothesis at α=0.05 level";
  if (pValueRounded < 0.1) return "Marginally significant (p < 0.1): Weak evidence against the null hypothesis";
  return "Not significant (p >= 0.1): Insufficient evidence to reject the null hypothesis";
}

function validateHypothesisIdentifiers(
  database: string | undefined,
  table: string,
  column: string,
  groupBy: string | undefined,
  groupColumn: string | undefined,
  where: string | undefined,
): ReturnType<typeof withTokenEstimate> | null {
  if (database !== undefined) {
    validateIdentifier(database, "database");
  }
  if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(table)) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name" });
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name" });
  }
  if (groupBy !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(groupBy)) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid groupBy column name" });
  }
  if (groupColumn !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(groupColumn)) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid groupColumn name" });
  }
  validateWhereClause(where);
  return null;
}

const NUMERIC_TYPES = new Set([
  "tinyint", "smallint", "mediumint", "int", "integer", "bigint",
  "decimal", "numeric", "float", "double", "real", "bit", "year",
]);

async function verifyNumericTargetColumn(
  adapter: MySQLAdapter,
  tblPart: string,
  dbPart: string | null,
  column: string,
): Promise<ReturnType<typeof withTokenEstimate> | null> {
  const tableCheckSql = `
    SELECT 1 FROM information_schema.TABLES
    WHERE TABLE_NAME = ? ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const tableRes = await adapter.executeReadQuery(tableCheckSql, dbPart ? [tblPart, dbPart] : [tblPart]);
  if (!tableRes.rows || tableRes.rows.length === 0) {
    return withTokenEstimate({ success: false, code: "TABLE_NOT_FOUND", category: "resource", recoverable: false, error: `Table '${tblPart}' not found` });
  }

  const typeCheckSql = `
    SELECT DATA_TYPE FROM information_schema.COLUMNS
    WHERE TABLE_NAME = ? AND COLUMN_NAME = ? ${dbPart ? "AND TABLE_SCHEMA = ?" : "AND TABLE_SCHEMA = DATABASE()"}
  `;
  const typeRes = await adapter.executeReadQuery(typeCheckSql, dbPart ? [tblPart, column, dbPart] : [tblPart, column]);
  const firstRow = typeRes.rows?.[0];
  if (!firstRow) {
    return withTokenEstimate({ success: false, code: "COLUMN_NOT_FOUND", category: "resource", recoverable: false, error: `Column '${column}' not found in table '${tblPart}'` });
  }
  const dataType = String(firstRow["DATA_TYPE"]).toLowerCase();
  if (!NUMERIC_TYPES.has(dataType)) {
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

async function executeTwoSampleHypothesisTest(
  adapter: MySQLAdapter,
  fullTableName: string,
  whereClause: string,
  column: string,
  groupColumn: string | undefined,
  group1: string | number | undefined,
  group2: string | number | undefined,
  hypothesizedMean: number,
  testType: "t_test" | "z_test",
): Promise<ReturnType<typeof withTokenEstimate>> {
  if (groupColumn === undefined || group1 === undefined || group2 === undefined) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "groupColumn, group1, and group2 are all required for a two-sample test" });
  }
  const sql = `
    SELECT \`${groupColumn}\` as group_key, COUNT(\`${column}\`) as n,
           AVG(\`${column}\`) as mean, STDDEV_SAMP(\`${column}\`) as stddev
    FROM ${fullTableName}
    ${whereClause ? whereClause + " AND " : "WHERE "} \`${groupColumn}\` IN (?, ?)
    GROUP BY \`${groupColumn}\`
  `;
  const result = await adapter.executeReadQuery(sql, [group1, group2]);
  const rows = result.rows ?? [];
  const row1 = rows.find((r) => String(r["group_key"]) === String(group1));
  const row2 = rows.find((r) => String(r["group_key"]) === String(group2));
  if (!row1 || !row2) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Could not find data for both groups" });
  }

  const n1 = Number(row1["n"] ?? 0);
  const mean1 = Number(row1["mean"] ?? 0);
  const stddev1 = Number(row1["stddev"] ?? 0);
  const n2 = Number(row2["n"] ?? 0);
  const mean2 = Number(row2["mean"] ?? 0);
  const stddev2 = Number(row2["stddev"] ?? 0);

  if (n1 < 2 || n2 < 2 || isNaN(stddev1) || isNaN(stddev2) || (stddev1 === 0 && stddev2 === 0)) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Insufficient data or zero variance in groups" });
  }

  const var1 = stddev1 * stddev1;
  const var2 = stddev2 * stddev2;
  const standardError = Math.sqrt(var1 / n1 + var2 / n2);
  const testStatistic = (mean1 - mean2 - hypothesizedMean) / standardError;
  const degreesOfFreedom = Math.pow(var1 / n1 + var2 / n2, 2) / (Math.pow(var1 / n1, 2) / (n1 - 1) + Math.pow(var2 / n2, 2) / (n2 - 1));
  const pValue = testType === "z_test" ? calculateZTestPValue(testStatistic) : calculateTTestPValue(testStatistic, degreesOfFreedom);
  const pValueRounded = Math.round(pValue * 1e6) / 1e6;

  return withTokenEstimate({
    success: true,
    data: {
      column,
      groupColumn,
      group1,
      group2,
      testType,
      tStat: testStatistic,
      degreesOfFreedom: testType === "t_test" ? degreesOfFreedom : null,
      pValue: pValueRounded,
      isSignificant: pValueRounded < 0.05,
      results: {
        interpretation: formatPValueInterpretation(pValueRounded),
        n1,
        mean1,
        stddev1,
        n2,
        mean2,
        stddev2,
        meanDifference: mean1 - mean2,
      },
    },
  });
}

function calculateOneSampleTestResults(
  n: number,
  sampleMean: number,
  sampleStdDev: number,
  hypothesizedMean: number,
  testType: "t_test" | "z_test",
  populationStdDev: number | undefined,
): Record<string, unknown> {
  if (n < 2 || isNaN(sampleStdDev) || sampleStdDev === 0) {
    return { error: "Insufficient data or zero variance", sampleSize: n };
  }
  const stddevUsed =
    testType === "z_test" && populationStdDev !== undefined
      ? populationStdDev
      : sampleStdDev;
  if (stddevUsed <= 0 || !Number.isFinite(stddevUsed)) {
    return { error: "Standard deviation must be greater than 0", sampleSize: n };
  }
  const standardError = stddevUsed / Math.sqrt(n);
  const testStatistic = (sampleMean - hypothesizedMean) / standardError;
  const degreesOfFreedom = n - 1;
  const pValue =
    testType === "z_test"
      ? calculateZTestPValue(testStatistic)
      : calculateTTestPValue(testStatistic, degreesOfFreedom);
  const pValueRounded = Math.round(pValue * 1e6) / 1e6;
  return {
    sampleSize: n,
    sampleMean,
    sampleStdDev,
    populationStdDev: testType === "z_test" ? (populationStdDev ?? null) : null,
    standardError,
    testStatistic,
    pValue: pValueRounded,
    degreesOfFreedom: testType === "t_test" ? degreesOfFreedom : null,
    interpretation: formatPValueInterpretation(pValueRounded),
  };
}

async function executeOneSampleHypothesisTest(
  adapter: MySQLAdapter,
  table: string,
  fullTableName: string,
  whereClause: string,
  column: string,
  hypothesizedMean: number,
  testType: "t_test" | "z_test",
  populationStdDev: number | undefined,
): Promise<unknown> {
  const sql = `SELECT COUNT(\`${column}\`) as n, AVG(\`${column}\`) as mean, STDDEV_SAMP(\`${column}\`) as stddev FROM ${fullTableName} ${whereClause}`;
  const row = (await adapter.executeReadQuery(sql)).rows?.[0];
  if (!row) {
    return withTokenEstimate({ success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "No data found" });
  }
  const resultObj = calculateOneSampleTestResults(
    Number(row["n"] ?? 0),
    Number(row["mean"] ?? 0),
    Number(row["stddev"] ?? 0),
    hypothesizedMean,
    testType,
    populationStdDev,
  );
  return withTokenEstimate(
    resultObj["error"] != null
      ? { success: false, code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: typeof resultObj["error"] === "string" ? resultObj["error"] : "Calculation error" }
      : { success: true, data: { table, column, testType, hypothesizedMean, results: resultObj } },
  );
}

async function handleStatsHypothesis(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      database,
      table,
      column,
      testType,
      hypothesizedMean,
      populationStdDev,
      where,
      groupBy,
      groupColumn,
      group1,
      group2,
    } = StatsHypothesisSchema.parse(params);

    const idErr = validateHypothesisIdentifiers(database, table, column, groupBy, groupColumn, where);
    if (idErr) return idErr;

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

    const targetErr = await verifyNumericTargetColumn(adapter, tblPart, dbPart, column);
    if (targetErr) return targetErr;

    const whereClause = where ? `WHERE (${where})` : "";
    if (groupColumn !== undefined || group1 !== undefined || group2 !== undefined) {
      return await executeTwoSampleHypothesisTest(
        adapter, fullTableName, whereClause, column, groupColumn, group1, group2, hypothesizedMean, testType,
      );
    }

    if (groupBy !== undefined) {
      return await executeGroupedHypothesisTest(
        adapter, table, fullTableName, whereClause, column, groupBy, hypothesizedMean, testType, populationStdDev,
      );
    }

    return await executeOneSampleHypothesisTest(
      adapter, table, fullTableName, whereClause, column, hypothesizedMean, testType, populationStdDev,
    );
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

async function executeGroupedHypothesisTest(
  adapter: MySQLAdapter,
  table: string,
  fullTableName: string,
  whereClause: string,
  column: string,
  groupBy: string,
  hypothesizedMean: number,
  testType: "t_test" | "z_test",
  populationStdDev: number | undefined,
): Promise<unknown> {
  const sql = `SELECT \`${groupBy}\` as group_key, COUNT(\`${column}\`) as n, AVG(\`${column}\`) as mean, STDDEV_SAMP(\`${column}\`) as stddev FROM ${fullTableName} ${whereClause} GROUP BY \`${groupBy}\` ORDER BY \`${groupBy}\``;
  const result = await adapter.executeReadQuery(sql);
  const groups = (result.rows ?? []).map((row) => ({
    groupKey: row["group_key"],
    results: calculateOneSampleTestResults(
      Number(row["n"]),
      Number(row["mean"]),
      Number(row["stddev"]),
      hypothesizedMean,
      testType,
      populationStdDev,
    ),
  }));
  return withTokenEstimate({
    success: true,
    data: { table, column, testType, hypothesizedMean, groupBy, groups, count: groups.length },
  });
}

/**
 * Hypothesis testing (t-test or z-test)
 */
export function createStatsHypothesisTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_stats_hypothesis",
    title: "Stats Hypothesis",
    description:
      "Perform one-sample t-test or z-test against a hypothesized mean. For z-test, provide populationStdDev (sigma) for accurate results. Use groupBy to test each group separately.",
    group: "stats",
    inputSchema: StatsHypothesisSchemaBase,
    outputSchema: TTestOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleStatsHypothesis(adapter, params),
  };
}
