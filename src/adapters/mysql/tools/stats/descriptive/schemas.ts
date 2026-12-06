import { z } from "zod";
import { isRecord } from "../../../../../utils/type-guards.js";
import { coerceStrictInt, coerceStrictNumber } from "../../../../../utils/validators.js";

export const DescriptiveStatsSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column name"),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

function omitDescriptiveAliases(obj: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const copy = { ...obj };
  for (const k of keys) Reflect.deleteProperty(copy, k);
  return copy;
}

const DESC_BASIC_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "col", "columnName", "fieldName", "c",
  "filter", "condition", "query", "sql",
] as const;

const PERCENTILES_ALIASES = [...DESC_BASIC_ALIASES, "p", "pct", "percentile"] as const;
const DISTRIBUTION_ALIASES = [...DESC_BASIC_ALIASES, "bucket", "num_buckets", "bucket_count", "numBuckets"] as const;
const TIME_SERIES_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "val", "value", "valColumn", "column", "col", "columnName",
  "time", "dateColumn", "timestamp", "date",
  "filter", "condition", "query", "sql",
] as const;
const SAMPLING_ALIASES = ["tableName", "name", "tbl", "table_name", "sample_size", "size", "limit", "filter", "condition", "query", "sql"] as const;

export const DescriptiveStatsSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitDescriptiveAliases(raw, DESC_BASIC_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const PercentilesSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column name"),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  percentiles: z.union([z.array(z.union([z.number(), z.string()])), z.string()]).optional().describe("Percentiles to calculate (array or comma-separated string)"),
  p: z.union([z.array(z.union([z.number(), z.string()])), z.string()]).optional().describe("Alias for percentiles"),
  pct: z.union([z.array(z.union([z.number(), z.string()])), z.string()]).optional().describe("Alias for percentiles"),
  percentile: z.union([z.array(z.union([z.number(), z.string()])), z.string()]).optional().describe("Alias for percentiles"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const PercentilesSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    let p = raw["percentiles"] ?? raw["p"] ?? raw["pct"] ?? raw["percentile"];
    if (typeof p === "number") {
      p = [p];
    } else if (typeof p === "string") {
      const trimmed = p.trim();
      p =
        trimmed === ""
          ? []
          : trimmed.split(",", 101).map((s) => coerceStrictNumber(s.trim()));
    }

    const obj = omitDescriptiveAliases(raw, PERCENTILES_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (p !== undefined) obj["percentiles"] = p;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    percentiles: z
      .array(z.preprocess(coerceStrictNumber, z.number().min(0).max(100)))
      .min(1, "At least one valid percentile must be specified")
      .max(100, "Cannot specify more than 100 percentiles")
      .default([25, 50, 75, 90, 95, 99]),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const DistributionSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to analyze"),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  buckets: z.number().optional().describe("Number of histogram buckets"),
  bucket: z.number().optional().describe("Alias for buckets"),
  num_buckets: z.number().optional().describe("Alias for buckets"),
  bucket_count: z.number().optional().describe("Alias for buckets"),
  numBuckets: z.number().optional().describe("Alias for buckets"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const DistributionSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const columnVal = raw["column"] ?? raw["col"] ?? raw["columnName"] ?? raw["fieldName"] ?? raw["c"];
    const bucketsVal = raw["buckets"] ?? raw["bucket"] ?? raw["num_buckets"] ?? raw["bucket_count"] ?? raw["numBuckets"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitDescriptiveAliases(raw, DISTRIBUTION_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (columnVal !== undefined) obj["column"] = columnVal;
    if (bucketsVal !== undefined) obj["buckets"] = bucketsVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    column: z.string().min(1, "column is required").max(64),
    buckets: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100)).default(10),
    where: z.string().max(10_000).optional(),
  }).strict()
);

export const TimeSeriesSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  valueColumn: z.string().optional().describe("Numeric column for values"),
  val: z.string().optional().describe("Alias for valueColumn"),
  value: z.string().optional().describe("Alias for valueColumn"),
  valColumn: z.string().optional().describe("Alias for valueColumn"),
  column: z.string().optional().describe("Alias for valueColumn"),
  col: z.string().optional().describe("Alias for valueColumn"),
  columnName: z.string().optional().describe("Alias for valueColumn"),
  timeColumn: z.string().optional().describe("Timestamp/datetime column"),
  time: z.string().optional().describe("Alias for timeColumn"),
  dateColumn: z.string().optional().describe("Alias for timeColumn"),
  timestamp: z.string().optional().describe("Alias for timeColumn"),
  date: z.string().optional().describe("Alias for timeColumn"),
  interval: z.string().optional().describe("Aggregation interval"),
  aggregation: z.string().optional().describe("Aggregation function"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z.number().optional().describe("Maximum number of data points"),
});

export const TimeSeriesSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const valCol = raw["valueColumn"] ?? raw["val"] ?? raw["value"] ?? raw["valColumn"] ?? raw["column"] ?? raw["col"] ?? raw["columnName"];
    const timeCol = raw["timeColumn"] ?? raw["time"] ?? raw["dateColumn"] ?? raw["timestamp"] ?? raw["date"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitDescriptiveAliases(raw, TIME_SERIES_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (valCol !== undefined) obj["valueColumn"] = valCol;
    if (timeCol !== undefined) obj["timeColumn"] = timeCol;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    valueColumn: z.string().min(1, "valueColumn is required").max(64),
    timeColumn: z.string().min(1, "timeColumn is required").max(64),
    interval: z.string().max(32).default("day"),
    aggregation: z.string().max(32).default("avg"),
    where: z.string().max(10_000).optional(),
    limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(50),
  }).strict()
);

export const SamplingSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  sampleSize: z.number().optional().describe("Number of rows to sample"),
  sample_size: z.number().optional().describe("Alias for sampleSize"),
  size: z.number().optional().describe("Alias for sampleSize"),
  limit: z.number().optional().describe("Alias for sampleSize"),
  columns: z
    .array(z.string())
    .optional()
    .describe("Columns to include (all if not specified)"),
  seed: z.number().optional().describe("Random seed for reproducibility"),
  where: z.string().optional().describe("Optional WHERE clause condition"),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const SamplingSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const raw = isRecord(val) ? val : {};
    const tableVal = raw["table"] ?? raw["tableName"] ?? raw["name"] ?? raw["tbl"] ?? raw["table_name"];
    const sampleSizeVal = raw["sampleSize"] ?? raw["sample_size"] ?? raw["size"] ?? raw["limit"];
    const whereVal = raw["where"] ?? raw["filter"] ?? raw["condition"] ?? raw["query"] ?? raw["sql"];
    const obj = omitDescriptiveAliases(raw, SAMPLING_ALIASES);
    if (tableVal !== undefined) obj["table"] = tableVal;
    if (sampleSizeVal !== undefined) obj["sampleSize"] = sampleSizeVal;
    if (whereVal !== undefined) obj["where"] = whereVal;
    return obj;
  },
  z.object({
    table: z.string().min(1, "table is required").max(130),
    sampleSize: z.preprocess(coerceStrictInt, z.number().int().min(0).max(1000)).default(10),
    columns: z.array(z.string().max(64)).max(100).optional(),
    seed: z.preprocess(coerceStrictInt, z.number().int()).optional(),
    where: z.string().max(10_000).optional(),
  }).strict()
);
