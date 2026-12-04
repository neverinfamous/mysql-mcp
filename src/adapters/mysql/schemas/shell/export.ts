import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";

export const ShellExportTableInputSchemaBase = z
  .object({
    schema: z.string().max(64).optional().describe("Source schema (database) name"),
    database: z.string().max(64).optional().describe("Alias for schema"),
    table: z.string().max(129).optional().describe("Table name to export"),
    tableName: z.string().max(129).optional().describe("Alias for table"),
    name: z.string().max(129).optional().describe("Alias for table"),
    tbl: z.string().max(129).optional().describe("Alias for table"),
    table_name: z.string().max(129).optional().describe("Alias for table"),
    outputPath: z
      .string().max(1024).optional()
      .describe("Output file path (absolute path recommended)"),
    outputUrl: z.string().max(1024).optional().describe("Alias for outputPath"),
    path: z.string().max(1024).optional().describe("Alias for outputPath"),
    file: z.string().max(1024).optional().describe("Alias for outputPath"),
    filepath: z.string().max(1024).optional().describe("Alias for outputPath"),
    url: z.string().max(1024).optional().describe("Alias for outputPath"),
    format: z
      .enum(["csv", "tsv"])
      .optional()
      .default("csv")
      .describe("Export format (csv or tsv)"),
    where: z
      .string()
      .max(10_000)
      .optional()
      .describe("WHERE clause for filtering rows (without WHERE keyword)"),
    filter: z.string().max(10_000).optional().describe("Alias for where"),
  })
  .strict()
  .describe("Export table to file using util.exportTable()");

export const ShellExportTableInputSchema = z.preprocess(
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
    const finalWhere = obj["where"] ?? obj["filter"];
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
      where: finalWhere,
      outputPath:
        obj["outputPath"] ??
        obj["outputUrl"] ??
        obj["path"] ??
        obj["file"] ??
        obj["filepath"] ??
        obj["url"],
    };
  },
  ShellExportTableInputSchemaBase
).refine((data) => data.table != null && data.table !== "", { message: "table is required" })
 .refine((data) => data.outputPath != null && data.outputPath !== "", { message: "outputPath is required" });
