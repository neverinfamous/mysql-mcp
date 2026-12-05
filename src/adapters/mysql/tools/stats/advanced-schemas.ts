import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { safePreprocessCsvSplit } from "../../schemas/preprocess-utils.js";

// =============================================================================
// Constants
// =============================================================================

/** Column types that typically contain long content (auto-excluded from top_n) */
export const LONG_CONTENT_TYPES = new Set([
  "text",
  "mediumtext",
  "longtext",
  "blob",
  "mediumblob",
  "longblob",
  "json",
  "geometry",
]);

/** Numeric types for summary detection */
export const NUMERIC_TYPES = new Set([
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

// =============================================================================
// Schemas
// =============================================================================

export const StatsTopNSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to sort by. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  n: z
    .unknown()
    .optional()
    .describe("Number of rows to return (default: 10, max: 100). Note: Pass n, not limit."),
  limit: z.unknown().optional().describe("Alias for n"),
  direction: z.unknown().optional().describe("Sort direction (default: desc)"),
  selectColumns: z
    .unknown()
    .optional()
    .describe("Columns to include (defaults to all except long text/blobs)"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

function omitStatsAliases(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy = { ...obj };
  for (const k of keys) Reflect.deleteProperty(copy, k);
  return copy;
}

const TOP_N_ALIASES = ["tableName", "name", "tbl", "table_name", "col", "columnName", "fieldName", "c", "limit", "sql", "query"] as const;
const DISTINCT_FREQ_ALIASES = ["tableName", "name", "tbl", "table_name", "col", "columnName", "fieldName", "c", "n", "sql", "query"] as const;
const SUMMARY_ALIASES = ["tableName", "name", "tbl", "table_name", "collection", "coll", "column", "col", "sql", "query"] as const;

export const StatsTopNSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const rawN = raw["n"] ?? raw["limit"];
    const rawSelectCols = raw["selectColumns"];
    const selectColsVal = typeof rawSelectCols === "string" ? safePreprocessCsvSplit(rawSelectCols) : rawSelectCols;
    const whereVal = raw["where"] ?? raw["sql"] ?? raw["query"];
    const dirVal = typeof raw["direction"] === "string" ? raw["direction"].toLowerCase() : raw["direction"];
    const obj = omitStatsAliases(raw, TOP_N_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (rawN !== undefined) obj["n"] = rawN;
    if (dirVal !== undefined) obj["direction"] = dirVal;
    if (selectColsVal !== undefined) obj["selectColumns"] = selectColsVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    n: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100)).default(10),
    direction: z.enum(["asc", "desc"]).default("desc"),
    selectColumns: z.array(z.string().max(64)).max(100).optional(),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const StatsDistinctSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to get distinct values for. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum values to return (default: 100)"),
  n: z.unknown().optional().describe("Alias for limit"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsDistinctSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const rawLimit = raw["limit"] ?? raw["n"];
    const whereVal = raw["where"] ?? raw["sql"] ?? raw["query"];
    const obj = omitStatsAliases(raw, DISTINCT_FREQ_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (rawLimit !== undefined) obj["limit"] = coerceStrictInt(rawLimit);
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(100),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const StatsFrequencySchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z
    .string()
    .optional()
    .describe("Column to get frequency distribution for. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
  n: z.unknown().optional().describe("Alias for limit"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsFrequencySchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const rawLimit = raw["limit"] ?? raw["n"];
    const whereVal = raw["where"] ?? raw["sql"] ?? raw["query"];
    const obj = omitStatsAliases(raw, DISTINCT_FREQ_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (rawLimit !== undefined) obj["limit"] = coerceStrictInt(rawLimit);
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(20),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const StatsSummarySchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  collection: z.string().optional().describe("Alias for table"),
  coll: z.string().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("Alias for columns"),
  col: z.unknown().optional().describe("Alias for columns"),
  columns: z
    .unknown()
    .optional()
    .describe(
      "Specific numeric columns to summarize (defaults to all numeric columns)",
    ),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"] ?? raw["collection"] ?? raw["coll"];
    const columnsVal = typeof raw["columns"] === "string"
      ? safePreprocessCsvSplit(raw["columns"])
      : (raw["columns"] ?? (typeof raw["column"] === "string" ? safePreprocessCsvSplit(raw["column"]) : raw["column"]) ?? (typeof raw["col"] === "string" ? safePreprocessCsvSplit(raw["col"]) : raw["col"]));
    const whereVal = raw["where"] ?? raw["sql"] ?? raw["query"];
    const obj = omitStatsAliases(raw, SUMMARY_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnsVal !== undefined) obj["columns"] = columnsVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "table is required").max(130),
    columns: z.array(z.string().max(64)).max(100).optional(),
    where: z.string().max(10_000).optional(),
  }).strict()
);
