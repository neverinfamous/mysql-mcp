import { z } from "zod";
import { booleanCoerce, booleanSchemaParam } from "./base.js";
import { toRecord } from "../../../../utils/type-guards.js";

export const ShellLoadDumpInputSchemaBase = z
  .object({
    inputDir: z
      .string()
      .max(1024)
      .optional()
      .describe("Directory containing MySQL Shell dump"),
    inputUrl: z.string().max(1024).optional().describe("Alias for inputDir"),
    dumpDir: z.string().max(1024).optional().describe("Alias for inputDir"),
    url: z.string().max(1024).optional().describe("Alias for inputDir"),
    path: z.string().max(1024).optional().describe("Alias for inputDir"),
    file: z.string().max(1024).optional().describe("Alias for inputDir"),
    filepath: z.string().max(1024).optional().describe("Alias for inputDir"),
    threads: z
      .number()
      .int()
      .min(1)
      .max(128)
      .optional()
      .default(4)
      .describe("Number of parallel threads"),
    dryRun: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Simulate load without executing"),
    includeSchemas: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe("Schemas to include"),
    includeSchema: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for includeSchemas"),
    excludeSchemas: z
      .array(z.string().max(64))
      .max(1000)
      .optional()
      .describe("Schemas to exclude"),
    excludeSchema: z.union([z.string().max(64), z.array(z.string().max(64)).max(1000)]).optional().describe("Alias for excludeSchemas"),
    includeTables: z
      .array(z.string().max(129))
      .max(1000)
      .optional()
      .describe("Tables to include (schema.table format)"),
    includeTable: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for includeTables"),
    excludeTables: z.array(z.string().max(129)).max(1000).optional().describe("Tables to exclude"),
    excludeTable: z.union([z.string().max(129), z.array(z.string().max(129)).max(1000)]).optional().describe("Alias for excludeTables"),
    ignoreExistingObjects: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Ignore existing objects instead of failing"),
    ignoreVersion: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Ignore version mismatch between dump and server"),
    resetProgress: booleanSchemaParam
      .optional()
      .default(false)
      .describe("Reset progress tracking and reload from start"),
    updateServerSettings: booleanSchemaParam
      .optional()
      .default(false)
      .describe(
        "Automatically enable local_infile on the server if disabled (requires SUPER or SYSTEM_VARIABLES_ADMIN privilege)",
      ),
  })
  .strict()
  .describe("Load dump to instance using util.loadDump()");

function nonEmptyStr(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() !== "" ? val : undefined;
}

export const ShellLoadDumpInputSchema = z
  .preprocess(
    (val: unknown) => {
      if (val === undefined || val === null || typeof val !== "object") return val;
      const obj = toRecord(val);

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
        inputDir:
          nonEmptyStr(obj["inputDir"]) ??
          nonEmptyStr(obj["inputUrl"]) ??
          nonEmptyStr(obj["dumpDir"]) ??
          nonEmptyStr(obj["url"]) ??
          nonEmptyStr(obj["path"]) ??
          nonEmptyStr(obj["file"]) ??
          nonEmptyStr(obj["filepath"]),
        includeTables: includeTablesArray,
        excludeTables: excludeTablesArray,
        includeSchemas: includeSchemasArray,
        excludeSchemas: excludeSchemasArray,
      };
    },
    ShellLoadDumpInputSchemaBase.extend({
      dryRun: booleanCoerce.optional().default(false),
      ignoreExistingObjects: booleanCoerce.optional().default(false),
      ignoreVersion: booleanCoerce.optional().default(false),
      resetProgress: booleanCoerce.optional().default(false),
      updateServerSettings: booleanCoerce.optional().default(false),
    }).strict(),
  )
  .refine(
    (data) => typeof data.inputDir === "string" && data.inputDir.trim().length > 0,
    { message: "inputDir (or inputUrl/dumpDir alias) is required and must be non-empty", path: ["inputDir"] },
  );
