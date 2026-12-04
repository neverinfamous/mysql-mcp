import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceBooleanFlag, defaultToEmpty } from "../preprocess-utils.js";

// --- CollationConvert ---
export const CollationConvertSchemaBase = z.object({
  table: z.string().optional().describe("Table name (Note: Pass a table name, not a raw string) (Required)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.union([z.array(z.string()), z.string()]).optional().describe("Column name (Note: Pass a column name, not a raw string) (Required)"),
  cols: z.union([z.array(z.string()), z.string()]).optional().describe("Alias for column"),
  columns: z.union([z.array(z.string()), z.string()]).optional().describe("Alias for column"),
  col: z.union([z.array(z.string()), z.string()]).optional().describe("Alias for column"),
  charset: z.string().optional().describe("Target character set (e.g., utf8mb4) (Required)"),
  targetCharset: z.string().optional().describe("Alias for charset"),
  collation: z.string().optional().describe("Target collation"),
  targetCollation: z.string().optional().describe("Alias for collation"),
  alias: z.string().optional().describe("Result column name (default: converted_value)"),
  as: z.string().optional().describe("Alias for alias"),
  where: z
    .string()
    .optional()
    .describe("Additional WHERE clause for filtering"),
  filter: z.string().optional().describe("Alias for where"),
  includeSourceColumn: z
    .union([z.boolean(), z.string()])
    .optional()
    .default(false)
    .describe(
      "Include source column in output (default: false). Set to true for full context.",
    ),
  limit: z.union([z.string(), z.number()]).optional().describe("Maximum number of rows to return (default: 50)"),
});

export const CollationConvertSchema = z
  .preprocess(
    (val) => {
      const v0 = defaultToEmpty(val);
      if (v0 === null || typeof v0 !== "object") return v0;
      const v1 = { ...toRecord(v0) };
      if (v1["charset"] === undefined && v1["targetCharset"] !== undefined) {
        v1["charset"] = v1["targetCharset"];
      }
      if (v1["collation"] === undefined && v1["targetCollation"] !== undefined) {
        v1["collation"] = v1["targetCollation"];
      }
      return v1;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      tbl: z.string().max(130).optional(),
      table_name: z.string().max(130).optional(),
      column: z.union([z.array(z.string().max(64)).max(10), z.string().max(1000)]).transform(v => Array.isArray(v) ? (typeof v[0] === "string" && v[0].includes(",") ? (v[0].split(",")[0] || v[0]).trim() : v[0]) : (typeof v === "string" && v.includes(",") ? (v.split(",")[0] || v).trim() : v)).optional(),
      cols: z.union([z.array(z.string().max(64)).max(10), z.string().max(1000)]).transform(v => Array.isArray(v) ? (typeof v[0] === "string" && v[0].includes(",") ? (v[0].split(",")[0] || v[0]).trim() : v[0]) : (typeof v === "string" && v.includes(",") ? (v.split(",")[0] || v).trim() : v)).optional(),
      columns: z.union([z.array(z.string().max(64)).max(10), z.string().max(1000)]).transform(v => Array.isArray(v) ? (typeof v[0] === "string" && v[0].includes(",") ? (v[0].split(",")[0] || v[0]).trim() : v[0]) : (typeof v === "string" && v.includes(",") ? (v.split(",")[0] || v).trim() : v)).optional(),
      col: z.union([z.array(z.string().max(64)).max(10), z.string().max(1000)]).transform(v => Array.isArray(v) ? (typeof v[0] === "string" && v[0].includes(",") ? (v[0].split(",")[0] || v[0]).trim() : v[0]) : (typeof v === "string" && v.includes(",") ? (v.split(",")[0] || v).trim() : v)).optional(),
      charset: z.string().max(64).optional(),
      targetCharset: z.string().max(64).optional(),
      collation: z.string().max(64).optional(),
      targetCollation: z.string().max(64).optional(),
      alias: z.string().max(64).optional(),
      as: z.string().max(64).optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      includeSourceColumn: z.preprocess(coerceBooleanFlag, z.boolean()).optional().default(false),
      limit: z.preprocess((v) => {
        if (v === undefined) return undefined;
        if (typeof v === "number") return v;
        if (typeof v === "string") {
          const trimmed = v.trim();
          return /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
        }
        return v;
      }, z.number().int().positive().max(1000).optional()),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? data.tbl ?? data.table_name ?? "",
    column: data.column ?? data.cols ?? data.columns ?? data.col ?? "",
    charset: data.charset ?? "",
    collation: data.collation ?? data.targetCollation,
    alias: data.alias ?? data.as ?? "converted_value",
    where: data.where || data.filter || undefined,
    includeSourceColumn: data.includeSourceColumn,
    limit: data.limit,
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  })
  .refine((data) => data.charset !== "", {
    message: "charset (or targetCharset alias) is required",
  })
  .refine(
    (data) =>
      data.limit === undefined ||
      (!Number.isNaN(data.limit) && Number.isInteger(data.limit) && data.limit > 0),
    { message: "limit must be a positive integer" },
  );
