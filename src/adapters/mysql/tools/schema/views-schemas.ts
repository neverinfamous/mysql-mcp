/**
 * MySQL Schema View Zod Schemas
 */

import { isRecord } from "../../../../utils/type-guards.js";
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

function parseStrictSafeInt(val: unknown): unknown {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  return val;
}

export const ListViewsSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  schemaName: z.string().optional().describe("Alias for schema"),
  databaseName: z.string().optional().describe("Alias for schema"),
  schema_name: z.string().optional().describe("Alias for schema"),
  database_name: z.string().optional().describe("Alias for schema"),
  limit: z.number().int().min(1).max(1000).default(50).describe("Maximum number of results to return"),
  offset: z.number().int().min(0).default(0).describe("Number of results to skip"),
  pattern: z
    .string()
    .optional()
    .describe("Filter pattern for view name (LIKE syntax, e.g. 'user_%')"),
  filter: z.string().optional().describe("Alias for pattern"),
  search: z.string().optional().describe("Alias for pattern"),
  view: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  name: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  viewName: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
  tableName: z.unknown().optional().describe("Anti-hallucination property. Do not use."),
});

export const ListViewsSchema = z
  .preprocess(
    (val: unknown) => {
      if (typeof val === "object" && val !== null) {
        const obj = (isRecord(val) ? val : {});
        return {
          ...obj,
          schema: firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS),
          limit: obj["limit"] !== undefined ? parseStrictSafeInt(obj["limit"]) : undefined,
          offset: obj["offset"] !== undefined ? parseStrictSafeInt(obj["offset"]) : undefined,
          pattern: obj["pattern"] ?? obj["filter"] ?? obj["search"],
          view: obj["view"] ?? obj["name"] ?? obj["viewName"] ?? obj["tableName"],
        };
      }
      return val;
    },
    z.object({
      schema: z.string().optional(),
      limit: z.number().int().min(1).max(1000).default(50),
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
      pattern: z.string().optional(),
      view: z.unknown().optional(),
    }),
  )
  .refine((data) => data.view === undefined, {
    message:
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
  name: z.string().default("").describe("View name"),
  view: z.string().default("").describe("Alias for name"),
  viewName: z.string().default("").describe("Alias for name"),
  tableName: z
    .string()
    .default("")
    .describe("Alias for name (anti-hallucination)"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  schemaName: z.string().optional().describe("Alias for schema"),
  databaseName: z.string().optional().describe("Alias for schema"),
  schema_name: z.string().optional().describe("Alias for schema"),
  database_name: z.string().optional().describe("Alias for schema"),
  definition: z
    .string()
    .default("")
    .describe("SELECT statement defining the view (required)"),
  query: z.string().default("").describe("Alias for definition"),
  sql: z.string().default("").describe("Alias for definition"),
  orReplace: z.boolean().default(false).describe("Use CREATE OR REPLACE"),
  replace: z.boolean().default(false).describe("Alias for orReplace"),
  algorithm: z.string().default("UNDEFINED").describe("View algorithm"),
  security: z.string().optional().describe("SQL SECURITY (DEFINER or INVOKER)"),
  checkOption: z.string().default("NONE").describe("WITH CHECK OPTION"),
});

function parseBoolFlag(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  return typeof v === "string" ? v.toLowerCase() === "true" : false;
}

export const CreateViewSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = (isRecord(val) ? val : {});
      return {
        ...obj,
        name: firstNonEmptyString(obj, VIEW_NAME_ALIAS_KEYS) ?? "",
        schema: firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS),
        definition:
          firstNonEmptyString(obj, ["definition", "query", "sql"]) ?? "",
        orReplace: parseBoolFlag(obj["orReplace"]) || parseBoolFlag(obj["replace"]),
        algorithm:
          typeof obj["algorithm"] === "string"
            ? obj["algorithm"].toUpperCase()
            : obj["algorithm"],
        security:
          typeof obj["security"] === "string"
            ? obj["security"].toUpperCase()
            : obj["security"],
        checkOption:
          typeof obj["checkOption"] === "string"
            ? obj["checkOption"].toUpperCase()
            : obj["checkOption"],
      };
    }
    return val;
  },
  z.object({
    name: z.string().min(1, "View name is required").describe("View name"),
    schema: z.string().optional(),
    definition: z
      .string()
      .min(1, "View definition (SELECT statement) is required")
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
  }),
);

export const CreateViewOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      viewName: z.string(),
    })
    .optional(),
});

export const DropViewSchemaBase = z.object({
  name: z.string().default("").describe("View name"),
  view: z.string().default("").describe("Alias for name"),
  viewName: z.string().default("").describe("Alias for name"),
  tableName: z
    .string()
    .default("")
    .describe("Alias for name (anti-hallucination)"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  schemaName: z.string().optional().describe("Alias for schema"),
  databaseName: z.string().optional().describe("Alias for schema"),
  schema_name: z.string().optional().describe("Alias for schema"),
  database_name: z.string().optional().describe("Alias for schema"),
  ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
});

export const DropViewSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = (isRecord(val) ? val : {});
      return {
        ...obj,
        name: firstNonEmptyString(obj, VIEW_NAME_ALIAS_KEYS) ?? "",
        schema: firstNonEmptyString(obj, SCHEMA_ALIAS_KEYS),
        ifExists:
          typeof obj["ifExists"] === "string"
            ? obj["ifExists"].toLowerCase() === "true"
            : obj["ifExists"],
      };
    }
    return val;
  },
  z.object({
    name: z.string().min(1, "View name is required").describe("View name"),
    schema: z.string().optional(),
    ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
  }),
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
