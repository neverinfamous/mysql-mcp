import { z } from "zod";
import { preprocessTableParams, safePreprocessJsonParse } from "./preprocess-utils.js";
import { toRecord } from "../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../utils/validators.js";

// =============================================================================
// Backup Schemas
// =============================================================================

// --- ExportTable ---
export const ExportTableSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  filepath: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a filepath. Tool returns data directly."),
  file: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a file. Tool returns data directly."),
  path: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a path. Tool returns data directly."),
  format: z
    .enum(["SQL", "CSV", "JSON", "sql", "csv", "json"])
    .transform((val) => {
      const u = val.toUpperCase();
      return u === "CSV" ? "CSV" : u === "JSON" ? "JSON" : "SQL";
    })
    .optional()
    .default("SQL")
    .describe("Export format"),
  where: z.string().max(10_000).optional().describe("WHERE clause to filter rows"),
  filter: z.string().max(10_000).optional().describe("Alias for where"),
  query: z.string().max(10_000).optional().describe("Alias for where"),
  condition: z.string().max(10_000).optional().describe("Alias for where"),
  limit: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe(
      "Maximum number of rows to export (default: 5). Set higher to export more rows.",
    ),
  batch: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe(
      "Rows per INSERT statement (default: 50). Higher values produce multi-row INSERT ... VALUES (...), (...) for smaller payloads.",
    ),
}).strict();

export const ExportTableSchema = z
  .preprocess(
    (input) => {
      const data = preprocessTableParams(input);
      if (typeof data === "object" && data !== null) {
        Reflect.deleteProperty(data, "tbl");
        Reflect.deleteProperty(data, "table_name");
      }
      return data;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      filepath: z.unknown().optional(),
      file: z.unknown().optional(),
      path: z.unknown().optional(),
      format: z
        .enum(["SQL", "CSV", "JSON", "sql", "csv", "json"])
        .transform((val) => {
      const u = val.toUpperCase();
      return u === "CSV" ? "CSV" : u === "JSON" ? "JSON" : "SQL";
    })
        .optional()
        .default("SQL"),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      condition: z.string().max(10_000).optional(),
      limit: z.preprocess(coerceStrictInt, z.number().int().positive("limit must be a positive integer").max(10000, "limit cannot exceed 10000")).default(5),
      batch: z.preprocess(coerceStrictInt, z.number().int().positive("batch must be a positive integer").max(1000, "batch cannot exceed 1000")).default(50),
    }).strict(),
  )
  .refine(
    (data) => data.filepath === undefined && data.file === undefined && data.path === undefined,
    { message: "Do not pass filepath, file, or path. This tool returns data directly in the response payload and does not write to a file." }
  )
  .transform((data) => {
    const where = data.where ?? data.filter ?? data.query ?? data.condition;
    return {
      table: data.table ?? data.tableName ?? data.name ?? "",
      format: data.format,
      ...(where !== undefined ? { where } : {}),
      limit: data.limit,
      batch: data.batch,
    };
  })
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  });

// --- ImportData ---
export const ImportDataSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  tbl: z.string().max(130).optional().describe("Alias for table"),
  filepath: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a filepath. Tool accepts raw data arrays."),
  file: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a file. Tool accepts raw data arrays."),
  path: z.string().max(512).optional().describe("FORBIDDEN: Do not pass a path. Tool accepts raw data arrays."),
  data: z
    .array(z.record(z.string(), z.unknown()))
    .max(10000, "Cannot import more than 10000 rows per call")
    .optional()
    .describe("Array of row objects to insert. (Do NOT pass a filepath string. To import a .sql file, use shell.importTable)"),
  rows: z.array(z.record(z.string(), z.unknown())).max(10000).optional().describe("Alias for data"),
  values: z.array(z.record(z.string(), z.unknown())).max(10000).optional().describe("Alias for data"),
  items: z.array(z.record(z.string(), z.unknown())).max(10000).optional().describe("Alias for data"),
}).strict();

export const ImportDataSchema = z
  .preprocess(
    (input) => {
      const data = preprocessTableParams(input);
      if (typeof data !== "object" || data === null) return data;
      const rec = toRecord(data);
      Reflect.deleteProperty(rec, "table_name");
      for (const key of ["data", "rows", "values", "items"]) {
        if (typeof rec[key] === "string") {
          try {
            rec[key] = safePreprocessJsonParse(rec[key]);
          } catch {
            // Keep raw value so Zod rejects oversized/malformed strings safely
          }
        }
      }
      return rec;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      tbl: z.string().max(130).optional(),
      filepath: z.unknown().optional(),
      file: z.unknown().optional(),
      path: z.unknown().optional(),
      data: z.array(z.record(z.string(), z.unknown())).max(10000).optional(),
      rows: z.array(z.record(z.string(), z.unknown())).max(10000).optional(),
      values: z.array(z.record(z.string(), z.unknown())).max(10000).optional(),
      items: z.array(z.record(z.string(), z.unknown())).max(10000).optional(),
    }).strict(),
  )
  .refine(
    (data) => data.filepath === undefined && data.file === undefined && data.path === undefined,
    { message: "Do not pass filepath, file, or path. This tool accepts raw data arrays directly in the 'data' property. To import a .sql file natively, use shell.importTable." }
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? data.tbl ?? "",
    data: data.data ?? data.rows ?? data.values ?? data.items ?? [],
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name/tbl alias) is required",
  });

// =============================================================================
// Output Schemas
// =============================================================================

import { BaseOutputSchema } from "./output-schemas.js";

export const ExportTableOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    csv: z.string().optional(),
    json: z.string().optional(),
    sql: z.string().optional(),
    rowCount: z.number()
  }).optional()
});

export const ImportDataOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    rowsInserted: z.number()
  }).optional()
});

export const CreateDumpOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    command: z.string(),
    note: z.string()
  }).optional()
});

export const RestoreDumpOutputSchema = CreateDumpOutputSchema;
