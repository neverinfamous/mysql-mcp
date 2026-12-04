import { z } from "zod";
import { isRecord } from "../../../../../utils/type-guards.js";

export const CorrelationSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column1: z.string().optional().describe("First numeric column"),
  column2: z.string().optional().describe("Second numeric column"),
  columnA: z.string().optional().describe("Alias for column1"),
  columnB: z.string().optional().describe("Alias for column2"),
  col1: z.string().optional().describe("Alias for column1"),
  col2: z.string().optional().describe("Alias for column2"),
  columnX: z.string().optional().describe("Alias for column1"),
  colX: z.string().optional().describe("Alias for column1"),
  x: z.string().optional().describe("Alias for column1"),
  c1: z.string().optional().describe("Alias for column1"),
  columnY: z.string().optional().describe("Alias for column2"),
  colY: z.string().optional().describe("Alias for column2"),
  y: z.string().optional().describe("Alias for column2"),
  c2: z.string().optional().describe("Alias for column2"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

function omitComparativeAliases(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy = { ...obj };
  for (const k of keys) Reflect.deleteProperty(copy, k);
  return copy;
}

const CORRELATION_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "columnA", "col1", "columnX", "colX", "x", "c1",
  "columnB", "col2", "columnY", "colY", "y", "c2",
  "filter", "condition", "query", "sql",
] as const;

const REGRESSION_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "x_column", "columnX", "column1", "colX", "x", "c1",
  "y_column", "columnY", "column2", "colY", "y", "c2",
  "filter", "condition", "query", "sql",
] as const;

const HISTOGRAM_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "col", "columnName", "fieldName", "c",
  "bucket", "num_buckets", "bucket_count", "numBuckets",
  "force", "refresh", "create",
] as const;

export const CorrelationSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const c1Val = raw["column1"] ?? raw["columnA"] ?? raw["col1"] ?? raw["columnX"] ?? raw["colX"] ?? raw["x"] ?? raw["c1"];
    const c2Val = raw["column2"] ?? raw["columnB"] ?? raw["col2"] ?? raw["columnY"] ?? raw["colY"] ?? raw["y"] ?? raw["c2"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitComparativeAliases(raw, CORRELATION_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (c1Val !== undefined) obj["column1"] = c1Val;
    if (c2Val !== undefined) obj["column2"] = c2Val;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    column1: z.string().min(1, "column1 is required").max(64),
    column2: z.string().min(1, "column2 is required").max(64),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const RegressionSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  xColumn: z.string().optional().describe("Independent variable column"),
  yColumn: z.string().optional().describe("Dependent variable column"),
  x_column: z.string().optional().describe("Alias for xColumn"),
  columnX: z.string().optional().describe("Alias for xColumn"),
  colX: z.string().optional().describe("Alias for xColumn"),
  x: z.string().optional().describe("Alias for xColumn"),
  c1: z.string().optional().describe("Alias for xColumn"),
  column1: z.string().optional().describe("Alias for xColumn"),
  y_column: z.string().optional().describe("Alias for yColumn"),
  columnY: z.string().optional().describe("Alias for yColumn"),
  colY: z.string().optional().describe("Alias for yColumn"),
  y: z.string().optional().describe("Alias for yColumn"),
  c2: z.string().optional().describe("Alias for yColumn"),
  column2: z.string().optional().describe("Alias for yColumn"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const RegressionSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const xVal = raw["xColumn"] ?? raw["x_column"] ?? raw["columnX"] ?? raw["column1"] ?? raw["colX"] ?? raw["x"] ?? raw["c1"];
    const yVal = raw["yColumn"] ?? raw["y_column"] ?? raw["columnY"] ?? raw["column2"] ?? raw["colY"] ?? raw["y"] ?? raw["c2"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitComparativeAliases(raw, REGRESSION_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (xVal !== undefined) obj["xColumn"] = xVal;
    if (yVal !== undefined) obj["yColumn"] = yVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    xColumn: z.string().min(1, "xColumn is required").max(64),
    yColumn: z.string().min(1, "yColumn is required").max(64),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const HistogramSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column for histogram"),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  buckets: z
    .number()
    .optional()
    .describe("Number of histogram buckets (max 1024)"),
  bucket: z.number().optional().describe("Alias for buckets"),
  num_buckets: z.number().optional().describe("Alias for buckets"),
  bucket_count: z.number().optional().describe("Alias for buckets"),
  numBuckets: z.number().optional().describe("Alias for buckets"),
  update: z
    .boolean()
    .optional()
    .describe("Whether to create/update the histogram"),
  force: z.boolean().optional().describe("Alias for update"),
  refresh: z.boolean().optional().describe("Alias for update"),
  create: z.boolean().optional().describe("Alias for update"),
});

export const HistogramSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    let updateVal = raw["update"] ?? raw["force"] ?? raw["refresh"] ?? raw["create"];
    if (typeof updateVal === "string") {
      const normalized = updateVal.trim().toLowerCase();
      if (normalized === "true" || normalized === "1") updateVal = true;
      else if (normalized === "false" || normalized === "0") updateVal = false;
    }

    let bucketsVal =
      raw["buckets"] ??
      raw["bucket"] ??
      raw["num_buckets"] ??
      raw["bucket_count"] ??
      raw["numBuckets"];
    if (typeof bucketsVal === "string") {
      const trimmed = bucketsVal.trim();
      if (/^[1-9]\d*$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed)) bucketsVal = parsed;
      }
    }

    const obj = omitComparativeAliases(raw, HISTOGRAM_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (bucketsVal !== undefined) obj["buckets"] = bucketsVal;
    if (updateVal !== undefined) obj["update"] = updateVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    buckets: z.number().int().min(1).max(100_000).default(16),
    update: z.boolean().default(false),
  }).strict()
);
