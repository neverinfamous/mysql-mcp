import { z } from "zod";
import { booleanCoerce, booleanSchemaParam } from "./base.js";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

export const ShellDumpInstanceInputSchemaBase = z
  .object({
    outputDir: z
      .string().max(1024).optional()
      .describe("Output directory for dump (must be empty or non-existent)"),
    outputUrl: z.string().max(1024).optional().describe("Alias for outputDir"),
    url: z.string().max(1024).optional().describe("Alias for outputDir"),
    path: z.string().max(1024).optional().describe("Alias for outputDir"),
    filepath: z.string().max(1024).optional().describe("Alias for outputDir"),
    dir: z.string().max(1024).optional().describe("Alias for outputDir"),
    directory: z.string().max(1024).optional().describe("Alias for outputDir"),
    threads: z
      .union([z.number().int().min(1).max(128), z.string().max(16)])
      .optional()
      .default(4)
      .describe("Number of parallel threads"),
    compression: z
      .enum(["none", "zstd", "gzip"])
      .optional()
      .default("zstd")
      .describe("Compression method"),
    dryRun: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Simulate dump without writing files"),
    includeSchemas: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe("Schemas to include (default: all non-system)"),
    includeSchema: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for includeSchemas"),
    excludeSchemas: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe("Schemas to exclude"),
    excludeSchema: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for excludeSchemas"),
    consistent: booleanSchemaParam
      .optional()
      .default(true)
      .describe("Use consistent snapshot"),
    users: booleanSchemaParam
      .optional()
      .default(true)
      .describe("Include user accounts and grants"),
  })
  .strict()
  .describe("Dump entire MySQL instance using util.dumpInstance()");

export const ShellDumpInstanceInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    
    const rawIncludeSchemas = obj["includeSchemas"] ?? obj["includeSchema"];
    const includeSchemasArray = Array.isArray(rawIncludeSchemas) 
      ? rawIncludeSchemas.map(String) 
      : typeof rawIncludeSchemas === "string" 
        ? [rawIncludeSchemas] 
        : undefined;

    const rawExcludeSchemas = obj["excludeSchemas"] ?? obj["excludeSchema"];
    const excludeSchemasArray = Array.isArray(rawExcludeSchemas) 
      ? rawExcludeSchemas.map(String) 
      : typeof rawExcludeSchemas === "string" 
        ? [rawExcludeSchemas] 
        : undefined;

    return {
      ...obj,
      outputDir:
        obj["outputDir"] ??
        obj["outputUrl"] ??
        obj["url"] ??
        obj["path"] ??
        obj["filepath"] ??
        obj["dir"] ??
        obj["directory"],
      includeSchemas: includeSchemasArray,
      excludeSchemas: excludeSchemasArray,
    };
  },
  ShellDumpInstanceInputSchemaBase.extend({
    threads: z.preprocess(coerceStrictInt, z.number().int().min(1).max(128).optional().default(4)),
    dryRun: booleanCoerce.optional().default(false),
    consistent: booleanCoerce.optional().default(true),
    users: booleanCoerce.optional().default(true),
  }).strict(),
).refine((data) => data.outputDir != null && data.outputDir !== "", { message: "outputDir or outputUrl is required" });

export const ShellDumpSchemasInputSchemaBase = z
  .object({
    schemas: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Schema names to dump"),
    schema: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for schemas"),
    schemaNames: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for schemas"),
    name: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for schemas"),
    database: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for schemas"),
    databases: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for schemas"),
    outputDir: z.string().max(1024).optional().describe("Output directory for dump"),
    outputUrl: z.string().max(1024).optional().describe("Alias for outputDir"),
    url: z.string().max(1024).optional().describe("Alias for outputDir"),
    path: z.string().max(1024).optional().describe("Alias for outputDir"),
    filepath: z.string().max(1024).optional().describe("Alias for outputDir"),
    threads: z
      .union([z.number().int().min(1).max(128), z.string().max(16)])
      .optional()
      .default(4)
      .describe("Number of parallel threads"),
    compression: z
      .enum(["none", "zstd", "gzip"])
      .optional()
      .default("zstd")
      .describe("Compression method"),
    dryRun: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Simulate dump without writing files"),
    includeTables: z
      .array(z.string().max(129))
      .max(1000)
      .optional()
      .describe("Tables to include (schema.table format)"),
    includeTable: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for includeTables"),
    excludeTables: z
      .array(z.string().max(129))
      .max(1000)
      .optional()
      .describe("Tables to exclude (schema.table format)"),
    excludeTable: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for excludeTables"),
    ddlOnly: booleanSchemaParam
      .optional()
      .default(false)
      .describe(
        "Dump only DDL (schema structure) without data or metadata requiring extra privileges (events, triggers, routines)",
      ),
  })
  .strict()
  .describe("Dump selected schemas using util.dumpSchemas()");

export const ShellDumpSchemasInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    const rawSchemas =
      obj["schemas"] ??
      obj["schema"] ??
      obj["schemaNames"] ??
      obj["name"] ??
      obj["database"] ??
      obj["databases"];
    const schemasArray = Array.isArray(rawSchemas) 
      ? rawSchemas.map(String) 
      : typeof rawSchemas === "string" 
        ? [rawSchemas] 
        : undefined;

    const rawIncludeTables = obj["includeTables"] ?? obj["includeTable"];
    const includeTablesArray = Array.isArray(rawIncludeTables) 
      ? rawIncludeTables.map(String) 
      : typeof rawIncludeTables === "string" 
        ? [rawIncludeTables] 
        : undefined;

    const rawExcludeTables = obj["excludeTables"] ?? obj["excludeTable"];
    const excludeTablesArray = Array.isArray(rawExcludeTables) 
      ? rawExcludeTables.map(String) 
      : typeof rawExcludeTables === "string" 
        ? [rawExcludeTables] 
        : undefined;

    return {
      ...obj,
      schemas: schemasArray,
      outputDir:
        obj["outputDir"] ??
        obj["outputUrl"] ??
        obj["url"] ??
        obj["path"] ??
        obj["filepath"],
      includeTables: includeTablesArray,
      excludeTables: excludeTablesArray,
    };
  },
  ShellDumpSchemasInputSchemaBase.extend({
    threads: z.preprocess(coerceStrictInt, z.number().int().min(1).max(128).optional().default(4)),
    dryRun: booleanCoerce.optional().default(false),
    ddlOnly: booleanCoerce.optional().default(false),
  }).strict(),
)
  .transform((data) => ({ ...data, schemas: data.schemas ?? [] }))
  .refine((data) => data.schemas.length > 0, {
    message: "At least one schema name is required",
  })
  .refine((data) => data.outputDir != null && data.outputDir !== "", { message: "outputDir or outputUrl is required" });

export const ShellDumpTablesInputSchemaBase = z
  .object({
    schema: z.string().max(64).optional().describe("Schema containing tables"),
    schemaName: z.string().max(64).optional().describe("Alias for schema"),
    database: z.string().max(64).optional().describe("Alias for schema"),
    tables: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Table names to dump"),
    tableNames: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for tables"),
    table: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for tables"),
    tableName: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for tables"),
    name: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for tables"),
    outputDir: z.string().max(1024).optional().describe("Output directory for dump"),
    outputUrl: z.string().max(1024).optional().describe("Alias for outputDir"),
    url: z.string().max(1024).optional().describe("Alias for outputDir"),
    path: z.string().max(1024).optional().describe("Alias for outputDir"),
    filepath: z.string().max(1024).optional().describe("Alias for outputDir"),
    threads: z
      .union([z.number().int().min(1).max(128), z.string().max(16)])
      .optional()
      .default(4)
      .describe("Number of parallel threads"),
    compression: z
      .enum(["none", "zstd", "gzip"])
      .optional()
      .default("zstd")
      .describe("Compression method"),
    where: z
      .union([z.string().max(10_000), z.record(z.string().max(129), z.string().max(10_000))])
      .optional()
      .describe('WHERE clauses per table ({tableName: "condition"})'),
    filter: z
      .union([z.string().max(10_000), z.record(z.string().max(129), z.string().max(10_000))])
      .optional()
      .describe("Alias for where"),
    dryRun: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Simulate dump without writing files"),
    all: booleanSchemaParam
      .optional()
      .default(false)
      .describe(
        "Dump all metadata for tables (triggers, etc.). Set to false if lacking privileges.",
      ),
  })
  .strict()
  .describe("Dump specific tables using util.dumpTables()");

export const ShellDumpTablesInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    const rawTables =
      obj["tables"] ??
      obj["tableNames"] ??
      obj["table"] ??
      obj["tableName"] ??
      obj["name"];
    const tablesArray = Array.isArray(rawTables) 
      ? rawTables.map(String) 
      : typeof rawTables === "string" 
        ? [rawTables] 
        : undefined;
    
    let whereClause = obj["where"] ?? obj["filter"];
    if (typeof whereClause === "string" && tablesArray !== undefined && tablesArray.length > 0) {
      const newWhere: Record<string, unknown> = {};
      for (const t of tablesArray) {
        newWhere[t] = whereClause;
      }
      whereClause = newWhere;
    }

    const rawSchema = obj["schema"] ?? obj["schemaName"] ?? obj["database"];

    return {
      ...obj,
      schema:
        typeof rawSchema === "string"
          ? rawSchema
          : typeof rawSchema === "number" || typeof rawSchema === "boolean"
            ? String(rawSchema)
            : "",
      tables: tablesArray,
      outputDir:
        obj["outputDir"] ??
        obj["outputUrl"] ??
        obj["url"] ??
        obj["path"] ??
        obj["filepath"],
      where: whereClause,
    };
  },
  ShellDumpTablesInputSchemaBase.extend({
    threads: z.preprocess(coerceStrictInt, z.number().int().min(1).max(128).optional().default(4)),
    dryRun: booleanCoerce.optional().default(false),
    all: booleanCoerce.optional().default(false),
  }).strict(),
)
  .transform((data) => ({ ...data, tables: data.tables ?? [] }))
  .refine((data) => data.schema != null && data.schema !== "", { message: "schema must not be empty" })
  .refine((data) => data.tables.length > 0, {
    message: "At least one table name is required",
  })
  .refine((data) => data.outputDir != null && data.outputDir !== "", { message: "outputDir or outputUrl is required" });
