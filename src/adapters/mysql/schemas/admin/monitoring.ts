import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictBoolean, coerceStrictInt } from "../../../../utils/validators.js";
import { copyWithoutAliases } from "../preprocess/core.js";

const STATUS_STRIP_SET: ReadonlySet<string> = new Set(["verbose", "extended", "detailed"]);
const STATUS_STRIP_WITH_JSON_SET: ReadonlySet<string> = new Set([
  "verbose",
  "extended",
  "detailed",
  "json",
]);

function normalizeFlagValue(val: unknown): unknown {
  return coerceStrictBoolean(val, true);
}

function normalizeStatusSummaryPreprocess(
  obj: unknown,
  includeJson = false,
): unknown {
  if (typeof obj !== "object" || obj === null) return obj ?? {};
  const raw = toRecord(obj);
  const data = copyWithoutAliases(raw, includeJson ? STATUS_STRIP_WITH_JSON_SET : STATUS_STRIP_SET);
  let summaryVal = data["summary"];
  const formatVal = data["format"];
  let rawVal = data["raw"];

  for (const key of ["verbose", "extended", "detailed"]) {
    const v = raw[key];
    if (v === true || v === "true" || v === 1 || v === "1") rawVal = true;
  }

  if (
    formatVal === "raw" ||
    formatVal === "full" ||
    rawVal === true ||
    rawVal === "true" ||
    rawVal === 1 ||
    rawVal === "1"
  ) {
    summaryVal = false;
  } else if (formatVal === "summary") {
    summaryVal = true;
  }

  summaryVal = normalizeFlagValue(summaryVal);
  rawVal = normalizeFlagValue(rawVal);

  if (summaryVal !== undefined) data["summary"] = summaryVal;
  if (formatVal !== undefined) data["format"] = formatVal;
  if (rawVal !== undefined) data["raw"] = rawVal;
  return data;
}

const SHOW_LIKE_ALIASES = [
  "pattern", "search", "filter", "name", "query", "sql",
  "variable", "variableName", "variable_name",
  "search_pattern", "searchPattern", "var", "varName",
] as const;

export const ShowProcesslistSchemaBase = z
  .object({
    full: z.boolean().optional().describe("Show full query text"),
    all: z.boolean().optional().describe("Alias for full"),
    verbose: z.boolean().optional().describe("Alias for full"),
    complete: z.boolean().optional().describe("Alias for full"),
    limit: z
      .number()
      .int()
      .positive({ error: "limit must be a positive integer" })
      .max(1000, { error: "limit cannot exceed 1000" })
      .optional()
      .describe(
        "Maximum number of processes to return (default: 10). Set higher to see all.",
      ),
    summary: z.boolean().optional().describe("Return only summarized counts"),
  })
  .strict();

export const ShowProcesslistSchema = z.preprocess((obj: unknown) => {
  if (typeof obj !== "object" || obj === null) return obj;
  const { all, verbose, complete, full, ...rest } = toRecord(obj);
  const rawLimit = rest["limit"];
  const normFull = normalizeFlagValue(full ?? all ?? verbose ?? complete);
  const normSummary = normalizeFlagValue(rest["summary"]);
  Reflect.deleteProperty(rest, "summary");
  return {
    ...rest,
    ...(normFull !== undefined ? { full: normFull } : {}),
    ...(normSummary !== undefined ? { summary: normSummary } : {}),
    ...(rawLimit !== undefined ? { limit: coerceStrictInt(rawLimit) } : {}),
  };
}, ShowProcesslistSchemaBase)
  .transform((data) => ({
    full: data.full ?? false,
    limit: data.limit ?? 10,
    summary: data.summary ?? false,
  }));

export const ShowStatusSchemaBase = z
  .object({
    like: z
      .string()
      .max(256)
      .optional()
      .describe("Filter variables by LIKE pattern (alias: pattern, search, filter)"),
    pattern: z.string().max(256).optional().describe("Alias for like"),
    search: z.string().max(256).optional().describe("Alias for like"),
    filter: z.string().max(256).optional().describe("Alias for like"),
    name: z.string().max(256).optional().describe("Alias for like"),
    query: z.string().max(256).optional().describe("Alias for like"),
    sql: z.string().max(256).optional().describe("Alias for like"),
    variable: z.string().max(256).optional().describe("Alias for like"),
    variableName: z.string().max(256).optional().describe("Alias for like"),
    variable_name: z.string().max(256).optional().describe("Alias for like"),
    search_pattern: z.string().max(256).optional().describe("Alias for like"),
    searchPattern: z.string().max(256).optional().describe("Alias for like"),
    var: z.string().max(256).optional().describe("Alias for like"),
    varName: z.string().max(256).optional().describe("Alias for like"),
    global: z
      .boolean()
      .optional()
      .default(true)
      .describe("Show global status"),
    limit: z
      .number()
      .int()
      .positive({ error: "limit must be a positive integer" })
      .max(1000, { error: "limit cannot exceed 1000" })
      .optional()
      .describe(
        "Maximum number of variables to return (default: 10). Set higher to see all.",
      ),
    summary: z.boolean().optional().describe("Return key metrics only"),
  })
  .strict();

export const ShowStatusSchema = z.preprocess((obj: unknown) => {
  if (typeof obj !== "object" || obj === null) return obj;
  const rec = { ...toRecord(obj) };
  let likeVal = rec["like"];
  Reflect.deleteProperty(rec, "like");
  for (const key of SHOW_LIKE_ALIASES) {
    if (likeVal === undefined && rec[key] !== undefined) likeVal = rec[key];
    Reflect.deleteProperty(rec, key);
  }
  const rawLimit = rec["limit"];
  const normGlobal = normalizeFlagValue(rec["global"]);
  const normSummary = normalizeFlagValue(rec["summary"]);
  Reflect.deleteProperty(rec, "global");
  Reflect.deleteProperty(rec, "summary");
  return {
    ...rec,
    ...(likeVal !== undefined ? { like: likeVal } : {}),
    ...(normGlobal !== undefined ? { global: normGlobal } : {}),
    ...(normSummary !== undefined ? { summary: normSummary } : {}),
    ...(rawLimit !== undefined ? { limit: coerceStrictInt(rawLimit) } : {}),
  };
}, ShowStatusSchemaBase)
  .transform((data) => ({
    ...(data.like !== undefined ? { like: data.like } : {}),
    global: data.global,
    limit: data.limit ?? 10,
    summary: data.summary ?? false,
  }));

export const ShowVariablesSchemaBase = z
  .object({
    like: z
      .string()
      .max(256)
      .optional()
      .describe("Filter variables by LIKE pattern (alias: pattern, search, filter)"),
    pattern: z.string().max(256).optional().describe("Alias for like"),
    search: z.string().max(256).optional().describe("Alias for like"),
    filter: z.string().max(256).optional().describe("Alias for like"),
    name: z.string().max(256).optional().describe("Alias for like"),
    query: z.string().max(256).optional().describe("Alias for like"),
    sql: z.string().max(256).optional().describe("Alias for like"),
    variable: z.string().max(256).optional().describe("Alias for like"),
    variableName: z.string().max(256).optional().describe("Alias for like"),
    variable_name: z.string().max(256).optional().describe("Alias for like"),
    search_pattern: z.string().max(256).optional().describe("Alias for like"),
    searchPattern: z.string().max(256).optional().describe("Alias for like"),
    var: z.string().max(256).optional().describe("Alias for like"),
    varName: z.string().max(256).optional().describe("Alias for like"),
    global: z
      .boolean()
      .optional()
      .default(true)
      .describe("Show global variables"),
    limit: z
      .number()
      .int()
      .positive({ error: "limit must be a positive integer" })
      .max(1000, { error: "limit cannot exceed 1000" })
      .optional()
      .describe(
        "Maximum number of variables to return (default: 10). Set higher to see all.",
      ),
    summary: z.boolean().optional().describe("Return key metrics only"),
  })
  .strict();

export const ShowVariablesSchema = z
  .preprocess((obj: unknown) => {
    if (typeof obj !== "object" || obj === null) return obj;
    const rec = { ...toRecord(obj) };
    let likeVal = rec["like"];
    Reflect.deleteProperty(rec, "like");
    for (const key of SHOW_LIKE_ALIASES) {
      if (likeVal === undefined && rec[key] !== undefined) likeVal = rec[key];
      Reflect.deleteProperty(rec, key);
    }
    const rawLimit = rec["limit"];
    const coercedLimit =
      rawLimit !== undefined ? coerceStrictInt(rawLimit) : undefined;
    const normGlobal = normalizeFlagValue(rec["global"]);
    const normSummary = normalizeFlagValue(rec["summary"]);
    Reflect.deleteProperty(rec, "global");
    Reflect.deleteProperty(rec, "summary");
    return {
      ...rec,
      ...(likeVal !== undefined ? { like: likeVal } : {}),
      ...(normGlobal !== undefined ? { global: normGlobal } : {}),
      ...(normSummary !== undefined ? { summary: normSummary } : {}),
      ...(rawLimit !== undefined ? { limit: coercedLimit } : {}),
    };
  }, ShowVariablesSchemaBase)
  .transform((data) => ({
    ...(data.like !== undefined ? { like: data.like } : {}),
    global: data.global,
    limit: data.limit ?? 10,
    summary: data.summary ?? false,
  }))
  .refine(
    (data) => Number.isInteger(data.limit) && data.limit > 0,
    { error: "limit must be a positive integer" },
  );

export const InnodbStatusSchemaBase = z
  .object({
    summary: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Return parsed summary with key metrics instead of full raw output (recommended). Defaults to true. Use raw=true for full text.",
      ),
    format: z
      .enum(["raw", "full", "summary"])
      .optional()
      .describe("Alias for summary (use 'raw' or 'full' for false)"),
    raw: z
      .boolean()
      .optional()
      .describe("Alias for summary (set to true for false)"),
    verbose: z.boolean().optional().describe("Alias for raw (set to true for raw)"),
    extended: z.boolean().optional().describe("Alias for raw (set to true for raw)"),
    detailed: z.boolean().optional().describe("Alias for raw (set to true for raw)"),
    json: z.boolean().optional().describe("Ignored alias"),
  })
  .strict();

export const InnodbStatusSchema = z.preprocess(
  (obj) => normalizeStatusSummaryPreprocess(obj, true),
  InnodbStatusSchemaBase,
);

export const ReplicationStatusSchemaBase = z
  .object({
    summary: z
      .boolean()
      .optional()
      .default(true)
      .describe(
        "Return key replication metrics only instead of full 50+ field output (recommended)",
      ),
    format: z
      .enum(["raw", "full", "summary"])
      .optional()
      .describe("Alias for summary (use 'raw' or 'full' for false)"),
    raw: z
      .boolean()
      .optional()
      .describe("Alias for summary (set to true for false)"),
    verbose: z.boolean().optional().describe("Anti-Hallucination Alias for raw=true"),
    extended: z
      .boolean()
      .optional()
      .describe("Anti-Hallucination Alias for raw=true"),
    detailed: z
      .boolean()
      .optional()
      .describe("Anti-Hallucination Alias for raw=true"),
  })
  .strict();

export const ReplicationStatusSchema = z.preprocess(
  (obj) => normalizeStatusSummaryPreprocess(obj, false),
  ReplicationStatusSchemaBase,
);

export const PoolStatsSchemaBase = z
  .object({
    summary: z
      .boolean()
      .optional()
      .default(true)
      .describe("Return key metrics only"),
    format: z
      .enum(["raw", "full", "summary"])
      .optional()
      .describe("Alias for summary (use 'raw' or 'full' for false)"),
    raw: z
      .boolean()
      .optional()
      .describe("Alias for summary (set to true for false)"),
    verbose: z.boolean().optional().describe("Anti-Hallucination Alias for raw=true"),
    extended: z
      .boolean()
      .optional()
      .describe("Anti-Hallucination Alias for raw=true"),
    detailed: z
      .boolean()
      .optional()
      .describe("Anti-Hallucination Alias for raw=true"),
  })
  .strict();

export const PoolStatsSchema = z.preprocess(
  (obj) => normalizeStatusSummaryPreprocess(obj, false),
  PoolStatsSchemaBase,
);

export const ServerHealthSchemaBase = z
  .object({
    summary: z.boolean().optional().describe("Return key metrics only"),
    format: z
      .enum(["raw", "full", "summary"])
      .optional()
      .describe("Controls detail level (raw, full, summary)"),
    raw: z
      .boolean()
      .optional()
      .describe("Alias for format='raw' (returns full metrics)"),
    verbose: z.boolean().optional().describe("Anti-Hallucination Alias for raw=true"),
    extended: z.boolean().optional().describe("Anti-Hallucination Alias for raw=true"),
    detailed: z
      .boolean()
      .optional()
      .describe("Anti-Hallucination Alias for raw=true"),
  })
  .strict();

export const ServerHealthSchema = z.preprocess(
  (obj) => normalizeStatusSummaryPreprocess(obj, false),
  ServerHealthSchemaBase,
);
