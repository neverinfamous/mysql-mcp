import { z } from "zod";
import { isRecord } from "../../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../../utils/validators.js";
import { preprocessTableParams } from "../../../schemas/preprocess-utils.js";

export {
  StatsRowNumberSchemaBase,
  StatsRankSchemaBase,
  StatsLagLeadSchemaBase,
  StatsRunningTotalSchemaBase,
  StatsMovingAvgSchemaBase,
  StatsNtileSchemaBase,
} from "./schemas-base.js";

function normalizeWindowBase(val: unknown): Record<string, unknown> {
  const processed = preprocessTableParams(val);
  const v: Record<string, unknown> = isRecord(processed) ? processed : {};

  let ob = v["orderBy"] ?? v["order_by"] ?? v["sort"] ?? v["sortBy"];
  if (Array.isArray(ob)) ob = ob.join(", ");

  let pb = v["partitionBy"] ?? v["partition_by"] ?? v["groupBy"] ?? v["group_by"];
  if (Array.isArray(pb)) pb = pb.join(", ");

  let sc = v["selectColumns"];
  if (typeof sc === "string") {
    sc = sc.includes(",") ? sc.split(",").map((s) => s.trim()) : [sc];
  }

  return {
    ...v,
    column:
      v["column"] ??
      v["col"] ??
      v["valueColumn"] ??
      v["columnName"] ??
      v["fieldName"] ??
      v["c"],
    orderBy: ob,
    partitionBy: pb,
    selectColumns: sc,
    asColumn: v["asColumn"] ?? v["as_column"] ?? v["alias"],
    where: v["where"] ?? v["filter"] ?? v["condition"] ?? v["sql"] ?? v["query"],
  };
}

const orderByField = z
  .string()
  .min(1, "orderBy is required")
  .refine((val) => !/^\s*SELECT\s/i.test(val), {
    message: "Do not pass a full SELECT query. Pass only the order condition.",
  })
  .refine((val) => !val.includes(";"), {
    message: "Invalid characters in orderBy",
  });

const partitionByField = z
  .string()
  .optional()
  .refine((val) => !val || !/^\s*SELECT\s/i.test(val), {
    message:
      "Do not pass a full SELECT query. Pass only the partition condition.",
  })
  .refine((val) => !val?.includes(";"), {
    message: "Invalid characters in partitionBy",
  });

const selectColumnsField = z
  .array(
    z.string().refine((val) => !val.includes(";"), {
      message: "Invalid characters in selectColumns",
    }),
  )
  .max(100)
  .optional();

const whereField = z
  .string()
  .optional()
  .refine((val) => !val || !/^\s*SELECT\s/i.test(val), {
    message:
      "Do not pass a full SELECT query. Pass only the filter condition.",
  })
  .refine((val) => !val?.includes(";"), {
    message: "Invalid characters in where clause",
  });

const limitField = z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(10);
const offsetField = z.preprocess(coerceStrictInt, z.number().int().min(0)).default(0);

function makeAsColumnField(defaultAlias: string): z.ZodDefault<z.ZodString> {
  return z
    .string()
    .min(1, "asColumn cannot be empty")
    .refine((val) => !val.includes(";") && !val.includes("`"), {
      message: "Invalid characters in asColumn",
    })
    .default(defaultAlias);
}

export const StatsRowNumberSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("row_number"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }),
);

export const StatsRankSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    return {
      ...v,
      method: v["method"] ?? v["rankType"] ?? v["rank_type"] ?? v["type"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    method: z.enum(["rank", "dense_rank", "percent_rank"]).default("rank"),
    asColumn: makeAsColumnField("rank"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }),
);

export const StatsLagLeadSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    column: z.string().min(1, "Column is required"),
    orderBy: orderByField,
    direction: z
      .preprocess(
        (val: unknown) => (typeof val === "string" ? val.toLowerCase() : val),
        z.enum(["lag", "lead"]),
      )
      .default("lag"),
    offset: z.preprocess(coerceStrictInt, z.number().int("offset must be an integer").min(1)).default(1),
    defaultValue: z
      .union([z.string(), z.number(), z.boolean()])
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
      .refine((val) => !val.includes(";") && !val.includes("`"), {
        message: "Invalid characters in asColumn",
      })
      .optional(),
  }),
);

export const StatsRunningTotalSchema = z.preprocess(
  normalizeWindowBase,
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    column: z.string().min(1, "Column is required"),
    orderBy: orderByField,
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("running_total"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }),
);

export const StatsMovingAvgSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    return {
      ...v,
      windowSize: v["windowSize"] ?? v["window_size"] ?? v["size"] ?? v["period"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    column: z.string().min(1, "Column is required"),
    orderBy: orderByField,
    windowSize: z.preprocess(coerceStrictInt, z.number().int("windowSize must be an integer").min(1).max(10000)).default(3),
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    asColumn: makeAsColumnField("moving_avg"),
    where: whereField,
    limit: limitField,
    offset: offsetField,
  }),
);

export const StatsNtileSchema = z.preprocess(
  (val: unknown) => {
    const v = normalizeWindowBase(val);
    return {
      ...v,
      buckets: v["buckets"] ?? v["quantiles"] ?? v["n"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "Table is required"),
    orderBy: orderByField,
    buckets: z.preprocess(coerceStrictInt, z.number().int("buckets must be an integer").min(1).max(10000)).default(4),
    partitionBy: partitionByField,
    selectColumns: selectColumnsField,
    where: whereField,
    limit: limitField,
    offset: offsetField,
    asColumn: makeAsColumnField("ntile"),
  }),
);
