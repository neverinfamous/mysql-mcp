/**
 * MySQL Statistics Tools - Hypothesis Testing
 *
 * Perform one-sample t-test or z-test against a hypothesized mean.
 */

import { z } from "zod";
import { isRecord, toFiniteNumber } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { verifyNumericColumnOrResponse, resolveStatsTableAndColumns } from "./numeric-column.js";
import { calculateTTestPValue, calculateZTestPValue } from "./math-utils.js";
import { TTestOutputSchema } from "../../schemas/stats.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import {
  validateWhereClause,
  coerceStrictNumber,
} from "../../../../utils/validators.js";

// =============================================================================
// Schemas
// =============================================================================

export const StatsHypothesisSchemaBase = z.object({
  database: z.string().max(64).optional().describe("Database name"),
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  tbl: z.string().max(130).optional().describe("Alias for table"),
  table_name: z.string().max(130).optional().describe("Alias for table"),
  column: z.string().max(64).optional().describe("Numeric column to test"),
  col: z.string().max(64).optional().describe("Alias for column"),
  columnName: z.string().max(64).optional().describe("Alias for column"),
  fieldName: z.string().max(64).optional().describe("Alias for column"),
  c: z.string().max(64).optional().describe("Alias for column"),
  testType: z.unknown().optional().describe("Type of test to perform"),
  test_type: z.unknown().optional().describe("Alias for testType"),
  type: z.unknown().optional().describe("Alias for testType"),
  hypothesizedMean: z.unknown().optional().describe("Null hypothesis mean to test against"),
  hypothesized_mean: z.unknown().optional().describe("Alias for hypothesizedMean"),
  mean: z.unknown().optional().describe("Alias for hypothesizedMean"),
  populationStdDev: z.unknown().optional().describe("Known population standard deviation (for z-test)"),
  population_stddev: z.unknown().optional().describe("Alias for populationStdDev"),
  stddev: z.unknown().optional().describe("Alias for populationStdDev"),
  groupBy: z.string().max(64).optional().describe("Column to group results by (for multiple one-sample tests)"),
  group_by: z.string().max(64).optional().describe("Alias for groupBy"),
  groupColumn: z.string().max(64).optional().describe("Column containing the two groups (for two-sample test)"),
  group_column: z.string().max(64).optional().describe("Alias for groupColumn"),
  group1: z.unknown().optional().describe("First group value"),
  group_1: z.unknown().optional().describe("Alias for group1"),
  group2: z.unknown().optional().describe("Second group value"),
  group_2: z.unknown().optional().describe("Alias for group2"),
  where: z.string().max(10_000).optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().max(10_000).optional().describe("Alias for where"),
  condition: z.string().max(10_000).optional().describe("Alias for where"),
  sql: z.string().max(10_000).optional().describe("Alias for where"),
  query: z.string().max(10_000).optional().describe("Alias for where"),
}).strict();

export const StatsHypothesisSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = { ...(isRecord(val) ? val : {}) };
    const table = obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"];
    const column = obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"];
    const where = obj["where"] ?? obj["filter"] ?? obj["condition"] ?? obj["sql"] ?? obj["query"];
    const rawTestType = obj["testType"] ?? obj["test_type"] ?? obj["type"];
    const testType = typeof rawTestType === "string" ? rawTestType.replace(/-/g, "_") : rawTestType;
    const hypothesizedMean = obj["hypothesizedMean"] ?? obj["hypothesized_mean"] ?? obj["mean"];
    const populationStdDev = obj["populationStdDev"] ?? obj["population_stddev"] ?? obj["stddev"];
    const groupBy = obj["groupBy"] ?? obj["group_by"];
    const groupColumn = obj["groupColumn"] ?? obj["group_column"];
    const group1 = obj["group1"] ?? obj["group_1"];
    const group2 = obj["group2"] ?? obj["group_2"];
    for (const alias of [
      "tableName", "name", "tbl", "table_name",
      "col", "columnName", "fieldName", "c",
      "filter", "condition", "sql", "query",
      "test_type", "type",
      "hypothesized_mean", "mean",
      "population_stddev", "stddev",
      "group_by", "group_column", "group_1", "group_2",
    ]) {
      Reflect.deleteProperty(obj, alias);
    }
    if (table !== undefined) obj["table"] = table;
    else Reflect.deleteProperty(obj, "table");
    if (column !== undefined) obj["column"] = column;
    else Reflect.deleteProperty(obj, "column");
    if (where !== undefined) obj["where"] = where;
    else Reflect.deleteProperty(obj, "where");
    if (testType !== undefined) obj["testType"] = testType;
    else Reflect.deleteProperty(obj, "testType");
    if (hypothesizedMean !== undefined) obj["hypothesizedMean"] = hypothesizedMean;
    else Reflect.deleteProperty(obj, "hypothesizedMean");
    if (populationStdDev !== undefined) obj["populationStdDev"] = populationStdDev;
    else Reflect.deleteProperty(obj, "populationStdDev");
    if (groupBy !== undefined) obj["groupBy"] = groupBy;
    else Reflect.deleteProperty(obj, "groupBy");
    if (groupColumn !== undefined) obj["groupColumn"] = groupColumn;
    else Reflect.deleteProperty(obj, "groupColumn");
    if (group1 !== undefined) obj["group1"] = group1;
    else Reflect.deleteProperty(obj, "group1");
    if (group2 !== undefined) obj["group2"] = group2;
    else Reflect.deleteProperty(obj, "group2");
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    testType: z.enum(["t_test", "z_test"]).default("t_test"),
    hypothesizedMean: z.preprocess(coerceStrictNumber, z.number()).default(0),
    populationStdDev: z
      .preprocess(coerceStrictNumber, z.number().gt(0, "populationStdDev must be greater than 0"))
      .optional(),
    groupBy: z.string().max(64).optional(),
    groupColumn: z.string().max(64).optional(),
    group1: z.union([z.string().max(256), z.number()]).optional(),
    group2: z.union([z.string().max(256), z.number()]).optional(),
    where: z.string().max(10_000).optional().refine(val => !val || !/^\s*SELECT\s/i.test(val), { message: "Do not pass a full SELECT query. Pass only the filter condition." }),
  }).strict()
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

  const n1 = toFiniteNumber(row1["n"]) ?? 0;
  const mean1 = toFiniteNumber(row1["mean"]) ?? 0;
  const stddev1 = toFiniteNumber(row1["stddev"]) ?? 0;
  const n2 = toFiniteNumber(row2["n"]) ?? 0;
  const mean2 = toFiniteNumber(row2["mean"]) ?? 0;
  const stddev2 = toFiniteNumber(row2["stddev"]) ?? 0;

  if (
    !Number.isFinite(n1) ||
    !Number.isFinite(n2) ||
    n1 < 2 ||
    n2 < 2 ||
    !Number.isFinite(stddev1) ||
    !Number.isFinite(stddev2) ||
    (stddev1 === 0 && stddev2 === 0)
  ) {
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
  if (
    !Number.isFinite(n) ||
    n < 2 ||
    !Number.isFinite(sampleMean) ||
    !Number.isFinite(sampleStdDev) ||
    sampleStdDev === 0
  ) {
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
    toFiniteNumber(row["n"]) ?? 0,
    toFiniteNumber(row["mean"]) ?? 0,
    toFiniteNumber(row["stddev"]) ?? 0,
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

    const colsToValidate: { value: string | undefined; label?: string }[] = [
      { value: column, label: "column" },
      ...(groupBy !== undefined ? [{ value: groupBy, label: "groupBy column" }] : []),
      ...(groupColumn !== undefined ? [{ value: groupColumn, label: "groupColumn" }] : []),
    ];
    const resolved = resolveStatsTableAndColumns(table, database, colsToValidate);
    if (!resolved.ok) return resolved.errorResponse;
    validateWhereClause(where);
    const { dbPart, tblPart, fullTableName } = resolved;

    const targetErr = await verifyNumericColumnOrResponse(adapter, tblPart, dbPart ?? null, column);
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
    groupKey: sanitizeLogValue(row["group_key"]),
    results: calculateOneSampleTestResults(
      toFiniteNumber(row["n"]) ?? 0,
      toFiniteNumber(row["mean"]) ?? 0,
      toFiniteNumber(row["stddev"]) ?? 0,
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
