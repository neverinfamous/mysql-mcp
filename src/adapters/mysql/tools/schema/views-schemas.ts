/**
 * MySQL Schema View Zod Schemas
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictBoolean, coerceStrictInt } from "../../../../utils/validators.js";
import { z } from "zod";
import { BaseOutputSchema } from "../../schemas/output-schemas.js";

function firstNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === "string" && val !== "") return val;
  }
  return undefined;
}

const SCHEMA_ALIAS_KEYS = [
  "schema",
  "database",
  "schemaName",
  "databaseName",
  "schema_name",
  "database_name",
] as const;

const VIEW_NAME_ALIAS_KEYS = ["name", "view", "viewName", "tableName"] as const;

export const ListViewsSchemaBase = z.object({
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  databaseName: z.string().max(64).optional().describe("Alias for schema"),
  schema_name: z.string().max(64).optional().describe("Alias for schema"),
  database_name: z.string().max(64).optional().describe("Alias for schema"),
  limit: z.number().int().min(1).max(1000).default(50).describe("Maximum number of results to return"),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0).describe("Number of results to skip"),
  pattern: z
    .string()
    .max(256)
    .optional()
    .describe("Filter pattern for view name (LIKE syntax, e.g. 'user_%')"),
  filter: z.string().max(256).optional().describe("Alias for pattern"),
  search: z.string().max(256).optional().describe("Alias for pattern"),
  view: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  name: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  viewName: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  tableName: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
}).strict();

export const ListViewsSchema = z
  .preprocess(
    (val: unknown) => {
      if (typeof val === "object" && val !== null) {
        const obj = { ...(isRecord(val) ? val : {}) };
        const schema = firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS);
        const limit = obj["limit"] !== undefined ? coerceStrictInt(obj["limit"]) : undefined;
        const offset = obj["offset"] !== undefined ? coerceStrictInt(obj["offset"]) : undefined;
        const pattern = obj["pattern"] ?? obj["filter"] ?? obj["search"];
        const view = obj["view"] ?? obj["name"] ?? obj["viewName"] ?? obj["tableName"];
        for (const alias of [
          "database", "schemaName", "databaseName", "schema_name", "database_name",
          "filter", "search", "name", "viewName", "tableName",
        ]) {
          Reflect.deleteProperty(obj, alias);
        }
        if (schema !== undefined) obj["schema"] = schema;
        else Reflect.deleteProperty(obj, "schema");
        if (limit !== undefined) obj["limit"] = limit;
        else Reflect.deleteProperty(obj, "limit");
        if (offset !== undefined) obj["offset"] = offset;
        else Reflect.deleteProperty(obj, "offset");
        if (pattern !== undefined) obj["pattern"] = pattern;
        else Reflect.deleteProperty(obj, "pattern");
        if (view !== undefined) obj["view"] = view;
        else Reflect.deleteProperty(obj, "view");
        return obj;
      }
      return val;
    },
    z.object({
      schema: z.string().max(64).optional(),
      limit: z.number().int().min(1).max(1000).default(50),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      pattern: z.string().max(256).optional(),
      view: z.unknown().optional(),
    }).strict(),
  )
  .refine((data) => data.view === undefined, {
    error:
      "🛠️ AUTONOMOUS HEALING: Do not pass 'view', 'name', or 'tableName' to mysql_list_views. To read data from a view, use mysql_read_query. To list views, you don't need to specify a view name.",
  });

export const ListViewsOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      views: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .optional(),
});

export const CreateViewSchemaBase = z.object({
  name: z.string().max(64).default("").describe("View name"),
  view: z.string().max(64).default("").describe("Alias for name"),
  viewName: z.string().max(64).default("").describe("Alias for name"),
  tableName: z
    .string()
    .max(64)
    .default("")
    .describe("Alias for name (anti-hallucination)"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  databaseName: z.string().max(64).optional().describe("Alias for schema"),
  schema_name: z.string().max(64).optional().describe("Alias for schema"),
  database_name: z.string().max(64).optional().describe("Alias for schema"),
  definition: z
    .string()
    .max(100_000)
    .default("")
    .describe("SELECT statement defining the view (required)"),
  query: z.string().max(100_000).default("").describe("Alias for definition"),
  sql: z.string().max(100_000).default("").describe("Alias for definition"),
  orReplace: z.boolean().optional().describe("Use CREATE OR REPLACE (default: false)"),
  replace: z.boolean().optional().describe("Alias for orReplace"),
  algorithm: z.string().max(32).default("UNDEFINED").describe("View algorithm"),
  security: z.string().max(32).optional().describe("SQL SECURITY (DEFINER or INVOKER)"),
  checkOption: z.string().max(32).default("NONE").describe("WITH CHECK OPTION"),
}).strict();

export const CreateViewSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const orReplaceVal = coerceStrictBoolean(obj["orReplace"]);
      const replaceVal = coerceStrictBoolean(obj["replace"]);
      const rawOrReplace =
        obj["orReplace"] !== undefined && orReplaceVal === undefined
          ? obj["orReplace"]
          : obj["replace"] !== undefined && replaceVal === undefined && orReplaceVal === undefined
            ? obj["replace"]
            : (orReplaceVal ?? replaceVal);
      const name = firstNonEmptyString(obj, VIEW_NAME_ALIAS_KEYS) ?? "";
      const schema = firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS);
      const definition = firstNonEmptyString(obj, ["definition", "query", "sql"]) ?? "";
      const algorithm =
        typeof obj["algorithm"] === "string" ? obj["algorithm"].toUpperCase() : obj["algorithm"];
      const security =
        typeof obj["security"] === "string" ? obj["security"].toUpperCase() : obj["security"];
      const checkOption =
        typeof obj["checkOption"] === "string" ? obj["checkOption"].toUpperCase() : obj["checkOption"];
      for (const alias of [
        "view", "viewName", "tableName",
        "database", "schemaName", "databaseName", "schema_name", "database_name",
        "query", "sql", "replace",
      ]) {
        Reflect.deleteProperty(obj, alias);
      }
      obj["name"] = name;
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      obj["definition"] = definition;
      if (rawOrReplace !== undefined) obj["orReplace"] = rawOrReplace;
      else Reflect.deleteProperty(obj, "orReplace");
      if (algorithm !== undefined) obj["algorithm"] = algorithm;
      else Reflect.deleteProperty(obj, "algorithm");
      if (security !== undefined) obj["security"] = security;
      else Reflect.deleteProperty(obj, "security");
      if (checkOption !== undefined) obj["checkOption"] = checkOption;
      else Reflect.deleteProperty(obj, "checkOption");
      return obj;
    }
    return val;
  },
  z.object({
    name: z.string().min(1, "View name is required").max(64).describe("View name"),
    schema: z.string().max(64).optional(),
    definition: z
      .string()
      .min(1, "View definition (SELECT statement) is required")
      .max(100_000)
      .describe("SELECT statement defining the view"),
    orReplace: z.boolean().default(false).describe("Use CREATE OR REPLACE"),
    algorithm: z
      .enum(["UNDEFINED", "MERGE", "TEMPTABLE"])
      .default("UNDEFINED")
      .describe("View algorithm"),
    security: z
      .enum(["DEFINER", "INVOKER"])
      .optional()
      .describe("SQL SECURITY"),
    checkOption: z
      .enum(["NONE", "CASCADED", "LOCAL"])
      .default("NONE")
      .describe("WITH CHECK OPTION"),
  }).strict(),
);

export const CreateViewOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      viewName: z.string(),
    })
    .optional(),
});

export const DropViewSchemaBase = z.object({
  name: z.string().max(64).default("").describe("View name"),
  view: z.string().max(64).default("").describe("Alias for name"),
  viewName: z.string().max(64).default("").describe("Alias for name"),
  tableName: z
    .string()
    .max(64)
    .default("")
    .describe("Alias for name (anti-hallucination)"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  databaseName: z.string().max(64).optional().describe("Alias for schema"),
  schema_name: z.string().max(64).optional().describe("Alias for schema"),
  database_name: z.string().max(64).optional().describe("Alias for schema"),
  ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
}).strict();

export const DropViewSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const name = firstNonEmptyString(obj, VIEW_NAME_ALIAS_KEYS) ?? "";
      const schema = firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS);
      const ifExists = coerceStrictBoolean(obj["ifExists"]);
      for (const alias of [
        "view", "viewName", "tableName",
        "database", "schemaName", "databaseName", "schema_name", "database_name",
      ]) {
        Reflect.deleteProperty(obj, alias);
      }
      obj["name"] = name;
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      if (ifExists !== undefined) obj["ifExists"] = ifExists;
      else Reflect.deleteProperty(obj, "ifExists");
      return obj;
    }
    return val;
  },
  z.object({
    name: z.string().min(1, "View name is required").max(64).describe("View name"),
    schema: z.string().max(64).optional(),
    ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
  }).strict(),
);

export const DropViewOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      viewName: z.string().optional(),
      skipped: z.boolean().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});
