import { z } from "zod";
import { BaseOutputSchema } from "../output-schemas.js";
import {
  toOptionalString,
  isStringArray,
} from "../../../../utils/type-guards.js";
import { coerceStrictBoolean } from "../../../../utils/validators.js";
import {
  preprocessIndexParams,
  preprocessTableParams,
} from "../preprocess-utils.js";

// --- CreateIndex ---

export const CreateIndexSchemaBase = z.object({
  name: z
    .union([z.string().max(64), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Index name"),
  indexName: z
    .union([z.string().max(64), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for name"),
  index_name: z
    .union([z.string().max(64), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for name"),
  table: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Table name"),
  tableName: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  tbl: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  table_name: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  columns: z
    .union([z.array(z.unknown()).max(64), z.string().max(512), z.record(z.string(), z.unknown())])
    .optional()
    .describe(
      "Columns to index. Anti-Hallucination Hint: Must be an array of strings (e.g. ['id', 'status']), not a single string or an array of objects.",
    ),
  column: z
    .union([z.array(z.unknown()).max(64), z.string().max(512), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for columns"),
  unique: z
    .union([z.boolean(), z.string().max(16)])
    .optional()
    .default(false)
    .describe("Create unique index"),
  type: z
    .preprocess(
      (val) => (typeof val === "string" ? val.toUpperCase() : val),
      z.enum(["BTREE", "HASH", "FULLTEXT", "SPATIAL"]),
    )
    .optional()
    .describe("Index type"),
  indexType: z
    .preprocess(
      (val) => (typeof val === "string" ? val.toUpperCase() : val),
      z.enum(["BTREE", "HASH", "FULLTEXT", "SPATIAL"]),
    )
    .optional()
    .describe("Alias for type"),
  ifNotExists: z
    .union([z.boolean(), z.string().max(16)])
    .optional()
    .default(false)
    .describe("Add IF NOT EXISTS clause"),
}).strict();

export const CreateIndexSchema = z
  .preprocess(preprocessIndexParams, CreateIndexSchemaBase)
  .superRefine((data, ctx) => {
    for (const [key, val] of [["unique", data.unique], ["ifNotExists", data.ifNotExists]] as const) {
      if (val !== undefined && typeof coerceStrictBoolean(val, true) !== "boolean") {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message: "Invalid boolean value; expected true/false",
        });
      }
    }
  })
  .transform((data) => {
    const unique = coerceStrictBoolean(data.unique, true);
    const ifNotExists = coerceStrictBoolean(data.ifNotExists, true);
    const name =
      toOptionalString(data.name) ??
      toOptionalString(data.indexName) ??
      toOptionalString(data.index_name);
    const columns = isStringArray(data.columns)
      ? data.columns
      : typeof data.columns === "string"
        ? [data.columns]
        : undefined;
    const type = data.type ?? data.indexType;
    return {
      ...(name !== undefined ? { name } : {}),
      table:
        toOptionalString(data.table) ??
        toOptionalString(data.tableName) ??
        toOptionalString(data.tbl) ??
        toOptionalString(data.table_name) ??
        "",
      ...(columns !== undefined ? { columns } : {}),
      ...(typeof unique === "boolean" ? { unique } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(typeof ifNotExists === "boolean" ? { ifNotExists } : {}),
    };
  })
  .refine((data) => data.name !== undefined && data.name !== "", {
    message: "name (or indexName alias) is required",
  })
  .refine((data) => data.table !== "", {
    message: "table (or tableName alias) is required",
  })
  .refine((data) => data.columns !== undefined && data.columns.length > 0, {
    message: "columns array is required and must not be empty",
  })
  .refine(
    (data) => !(data.unique && (data.type === "FULLTEXT" || data.type === "SPATIAL")),
    { message: "FULLTEXT and SPATIAL indexes cannot be unique" },
  );

export const CreateIndexOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      indexName: z.string(),
      skipped: z.boolean().optional(),
      reason: z.string().optional(),
      warning: z.string().optional(),
    })
    .loose()
    .optional(),
});

// --- GetIndexes ---

export const GetIndexesSchemaBase = z.object({
  table: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Table name"),
  tableName: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  name: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  tbl: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
  table_name: z
    .union([z.string().max(130), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Alias for table"),
}).strict();

export const GetIndexesSchema = z
  .preprocess(preprocessTableParams, GetIndexesSchemaBase)
  .transform((data) => ({
    table:
      toOptionalString(data.table) ??
      toOptionalString(data.tableName) ??
      toOptionalString(data.name) ??
      "",
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  });

export const GetIndexesOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      exists: z.boolean(),
      indexes: z.array(z.record(z.string(), z.unknown())),
    })
    .loose()
    .optional(),
});
