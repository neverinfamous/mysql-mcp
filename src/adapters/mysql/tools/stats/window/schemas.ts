import { z } from "zod";
import { isRecord } from "../../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../../utils/validators.js";
import {
  preprocessTableParams,
  safePreprocessCsvSplit,
} from "../../../schemas/preprocess-utils.js";

export {
  StatsRowNumberSchemaBase,
  StatsRankSchemaBase,
  StatsLagLeadSchemaBase,
  StatsRunningTotalSchemaBase,
  StatsMovingAvgSchemaBase,
  StatsNtileSchemaBase,
} from "./schemas-base.js";

const WINDOW_BASE_ALIASES = [
  "tableName", "name", "tbl", "table_name",
  "col", "valueColumn", "columnName", "fieldName", "c",
  "order_by", "sort", "sortBy",
  "partition_by", "groupBy", "group_by",
  "as_column", "alias",
  "filter", "condition", "sql", "query",
] as const;

const WINDOW_RANK_ALIASES = ["rankType", "rank_type", "type"] as const;
const MOVING_AVG_ALIASES = ["window_size", "size", "period"] as const;
const NTILE_ALIASES = ["quantiles", "n"] as const;
const SELECT_PREFIX_RE = /^\s*SELECT\s/i;

function normalizeWindowBase(val: unknown): Record<string, unknown> {
  const processed = preprocessTableParams(val);
  const v: Record<string, unknown> = isRecord(processed) ? { ...processed } : {};

  let ob = v["orderBy"] ?? v["order_by"] ?? v["sort"] ?? v["sortBy"];
  if (Array.isArray(ob) && ob.length <= 16) ob = ob.join(", ");

  let pb = v["partitionBy"] ?? v["partition_by"] ?? v["groupBy"] ?? v["group_by"];
  if (Array.isArray(pb) && pb.length <= 16) pb = pb.join(", ");

  let sc = v["selectColumns"];
  if (typeof sc === "string") {
    sc = safePreprocessCsvSplit(sc);
  }

  const colVal =
    v["column"] ??
    v["col"] ??
    v["valueColumn"] ??
    v["columnName"] ??
    v["fieldName"] ??
    v["c"];
  const asColVal = v["asColumn"] ?? v["as_column"] ?? v["alias"];
  const whereVal = v["where"] ?? v["filter"] ?? v["condition"] ?? v["sql"] ?? v["query"];

  for (const k of WINDOW_BASE_ALIASES) {
    Reflect.deleteProperty(v, k);
  }
  if (colVal !== undefined) v["column"] = colVal;
  if (ob !== undefined) v["orderBy"] = ob;
  if (pb !== undefined) v["partitionBy"] = pb;
  if (sc !== undefined) v["selectColumns"] = sc;
  if (asColVal !== undefined) v["asColumn"] = asColVal;
  if (whereVal !== undefined) v["where"] = whereVal;
  return v;
}

const orderByField = z
  .string()
  .min(1, "orderBy is required")
  .max(500)
  .refine((val) => !SELECT_PREFIX_RE.test(val), {
    error: "Do not pass a full SELECT query. Pass only the order condition.",
  })
  .refine((val) => !val.includes(";"), {
    error: "Invalid characters in orderBy",
  });

const partitionByField = z
  .string()
  .max(500)
  .optional()
  .refine((val) => !val || !SELECT_PREFIX_RE.test(val), {
    error:
      "Do not pass a full SELECT query. Pass only the partition condition.",
  })
  .refine((val) => !val?.includes(";"), {
    error: "Invalid characters in partitionBy",
  });

const selectColumnsField = z
  .array(
    z.string().max(64).refine((val) => !val.includes(";"), {
      error: "Invalid characters in selectColumns",
    }),
  )
  .max(100)
  .optional();

const whereField = z
  .string()
  .max(10_000)
  .optional()
  .refine((val) => !val || !SELECT_PREFIX_RE.test(val), {
    error:
      "Do not pass a full SELECT query. Pass only the filter condition.",
  })
  .refine((val) => !val?.includes(";"), {
    error: "Invalid characters in where clause",
  });

const limitField = z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(10);
const offsetField = z.preprocess(coerceStrictInt, z.number().int().min(0).max(100_000)).default(0);

function makeAsColumnField(defaultAlias: string): z.ZodDefault<z.ZodString> {
  return z
    .string()
    .min(1, "asColumn cannot be empty")
    .max(64)
    .refine((val) => !val.includes(";") && !val.includes("`"), {
      error: "Invalid characters in asColumn",
    })
    .default(defaultAlias);
}

export const StatsRowNumberSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("row_number"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }).strict(),
);

export const StatsRankSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    const methodVal = v["method"] ?? v["rankType"] ?? v["rank_type"] ?? v["type"];
    for (const k of WINDOW_RANK_ALIASES) Reflect.deleteProperty(v, k);
    if (methodVal !== undefined) v["method"] = methodVal;
    return v;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    method: z.enum(["rank", "dense_rank", "percent_rank"]).default("rank"),
    asColumn: makeAsColumnField("rank"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }).strict(),
);

export const StatsLagLeadSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    column: z.string().min(1, "Column is required").max(64),
    orderBy: orderByField,
    direction: z
      .preprocess(
        (val: unknown) => (typeof val === "string" ? val.toLowerCase() : val),
        z.enum(["lag", "lead"]),
      )
      .default("lag"),
    offset: z.preprocess(coerceStrictInt, z.number().int("offset must be an integer").min(1).max(10000)).default(1),
    defaultValue: z
      .union([z.string().max(500), z.number(), z.boolean()])
      .transform((v) => String(v))
      .optional(),
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    where: whereField,
    limit: limitField,
    paginationOffset: offsetField,
    asColumn: z
      .string()
      .min(1, "asColumn cannot be empty")
      .max(64)
      .refine((val) => !val.includes(";") && !val.includes("`"), {
        error: "Invalid characters in asColumn",
      })
      .optional(),
  }).strict(),
);

export const StatsRunningTotalSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    column: z.string().min(1, "Column is required").max(64),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("running_total"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }).strict(),
);

export const StatsMovingAvgSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    const windowSizeVal = v["windowSize"] ?? v["window_size"] ?? v["size"] ?? v["period"];
    for (const k of MOVING_AVG_ALIASES) Reflect.deleteProperty(v, k);
    if (windowSizeVal !== undefined) v["windowSize"] = windowSizeVal;
    return v;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    column: z.string().min(1, "Column is required").max(64),
    orderBy: orderByField,
    windowSize: z.preprocess(coerceStrictInt, z.number().int("windowSize must be an integer").min(1).max(10000)).default(3),
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("moving_avg"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }).strict(),
);

export const StatsNtileSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    const bucketsVal = v["buckets"] ?? v["quantiles"] ?? v["n"];
    for (const k of NTILE_ALIASES) Reflect.deleteProperty(v, k);
    if (bucketsVal !== undefined) v["buckets"] = bucketsVal;
    return v;
  },
  z.object({
    database: z.string().max(64).optional(),
    table: z.string().min(1, "Table is required").max(130),
    orderBy: orderByField,
    buckets: z.preprocess(coerceStrictInt, z.number().int("buckets must be an integer").min(1).max(10000)).default(4),
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    where: whereField,
    limit: limitField,
    offset: offsetField,
    asColumn: makeAsColumnField("ntile"),
  }).strict(),
);
