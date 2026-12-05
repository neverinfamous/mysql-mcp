import { z } from "zod";
import { booleanCoerce, booleanSchemaParam } from "./base.js";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

export const ShellImportTableInputSchemaBase = z
  .object({
    inputPath: z
      .string().max(1024).optional()
      .describe("Input file path (absolute path)"),
    inputUrl: z.string().max(1024).optional().describe("Alias for inputPath"),
    path: z.string().max(1024).optional().describe("Alias for inputPath"),
    file: z.string().max(1024).optional().describe("Alias for inputPath"),
    filepath: z.string().max(1024).optional().describe("Alias for inputPath"),
    url: z.string().max(1024).optional().describe("Alias for inputPath"),
    schema: z.string().max(64).optional().describe("Target schema (database) name"),
    database: z.string().max(64).optional().describe("Alias for schema"),
    table: z.string().max(129).optional().describe("Target table name"),
    tableName: z.string().max(129).optional().describe("Alias for table"),
    name: z.string().max(129).optional().describe("Alias for table"),
    tbl: z.string().max(129).optional().describe("Alias for table"),
    table_name: z.string().max(129).optional().describe("Alias for table"),
    threads: z
      .union([z.number().int().min(1).max(128), z.string().max(16)])
      .optional()
      .default(4)
      .describe("Number of parallel threads"),
    skipRows: z
      .union([z.number().int().min(0).max(100_000_000), z.string().max(16)])
      .optional()
      .describe("Number of header rows to skip"),
    columns: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe(
        "Column names to map input fields to, in order. Maps Nth field from file to Nth column name in this array",
      ),
    fieldsTerminatedBy: z
      .string()
      .max(32)
      .optional()
      .describe(
        'Field delimiter. For CSV files, explicitly set to "," as delimiter is not auto-detected',
      ),
    fieldsEnclosedBy: z
      .string()
      .max(16)
      .optional()
      .describe('Character used to enclose fields, e.g. \'"\' for standard CSV'),
    linesTerminatedBy: z.string().max(32).optional().describe("Line delimiter"),
    updateServerSettings: booleanSchemaParam
      .optional()
      .default(false)
      .describe(
        "Automatically enable local_infile on the server if disabled (requires SUPER or SYSTEM_VARIABLES_ADMIN privilege)",
      ),
  })
  .strict()
  .describe("Parallel table import using util.importTable()");

export const ShellImportTableInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    const rawSchema = obj["schema"] ?? obj["database"];
    const rawTable =
      obj["table"] ??
      obj["tableName"] ??
      obj["name"] ??
      obj["tbl"] ??
      obj["table_name"];
    return {
      ...obj,
      schema:
        typeof rawSchema === "number" || typeof rawSchema === "boolean"
          ? String(rawSchema)
          : rawSchema,
      table:
        typeof rawTable === "number" || typeof rawTable === "boolean"
          ? String(rawTable)
          : rawTable,
      inputPath:
        obj["inputPath"] ??
        obj["inputUrl"] ??
        obj["path"] ??
        obj["file"] ??
        obj["filepath"] ??
        obj["url"],
    };
  },
  ShellImportTableInputSchemaBase.extend({
    threads: z.preprocess(coerceStrictInt, z.number().int().min(1).max(128).optional().default(4)),
    skipRows: z.preprocess(coerceStrictInt, z.number().int().min(0).max(100_000_000).optional()),
    updateServerSettings: booleanCoerce.optional().default(false),
  }).strict(),
).refine((data) => data.table != null && data.table !== "", { message: "table is required" })
 .refine((data) => data.inputPath != null && data.inputPath !== "", { message: "inputPath is required" });

export const ShellImportJSONInputSchemaBase = z
  .object({
    inputPath: z.string().max(1024).optional().describe("JSON file path (absolute path)"),
    inputUrl: z.string().max(1024).optional().describe("Alias for inputPath"),
    path: z.string().max(1024).optional().describe("Alias for inputPath"),
    file: z.string().max(1024).optional().describe("Alias for inputPath"),
    filepath: z.string().max(1024).optional().describe("Alias for inputPath"),
    url: z.string().max(1024).optional().describe("Alias for inputPath"),
    schema: z.string().max(64).optional().describe("Target schema (database) name"),
    database: z.string().max(64).optional().describe("Alias for schema"),
    collection: z
      .string().max(129).optional()
      .describe("Target collection or table name"),
    collectionName: z.string().max(129).optional().describe("Alias for collection"),
    table: z.string().max(129).optional().describe("Alias for collection"),
    tableName: z.string().max(129).optional().describe("Alias for collection"),
    name: z.string().max(129).optional().describe("Alias for collection"),
    coll: z.string().max(129).optional().describe("Alias for collection"),
    tbl: z.string().max(129).optional().describe("Alias for collection"),
    table_name: z.string().max(129).optional().describe("Alias for collection"),
    tableColumn: z
      .string()
      .max(64)
      .optional()
      .describe("Column name for JSON data when importing to table"),
    convertBsonTypes: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Convert BSON types from MongoDB exports"),
  })
  .strict()
  .describe("Import JSON documents using util.importJson()");

export const ShellImportJSONInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    const rawSchema = obj["schema"] ?? obj["database"];
    const rawCollection =
      obj["collection"] ??
      obj["collectionName"] ??
      obj["table"] ??
      obj["tableName"] ??
      obj["name"] ??
      obj["coll"] ??
      obj["tbl"] ??
      obj["table_name"];
    return {
      ...obj,
      schema:
        typeof rawSchema === "number" || typeof rawSchema === "boolean"
          ? String(rawSchema)
          : rawSchema,
      collection:
        typeof rawCollection === "number" || typeof rawCollection === "boolean"
          ? String(rawCollection)
          : rawCollection,
      inputPath:
        obj["inputPath"] ??
        obj["inputUrl"] ??
        obj["path"] ??
        obj["file"] ??
        obj["filepath"] ??
        obj["url"],
    };
  },
  ShellImportJSONInputSchemaBase.extend({
    convertBsonTypes: booleanCoerce.optional().default(false),
  }).strict(),
).refine((data) => data.collection != null && data.collection !== "", { message: "collection is required" })
 .refine((data) => data.inputPath != null && data.inputPath !== "", { message: "inputPath is required" });
