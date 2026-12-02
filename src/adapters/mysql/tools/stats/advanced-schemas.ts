import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

// =============================================================================
// Constants
// =============================================================================

/** Column types that typically contain long content (auto-excluded from top_n) */
export const LONG_CONTENT_TYPES = new Set([
  "text",
  "mediumtext",
  "longtext",
  "blob",
  "mediumblob",
  "longblob",
  "json",
  "geometry",
]);

/** Numeric types for summary detection */
export const NUMERIC_TYPES = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "bigint",
  "decimal",
  "numeric",
  "float",
  "double",
]);

// =============================================================================
// Schemas
// =============================================================================

export const StatsTopNSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to sort by. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  n: z
    .unknown()
    .optional()
    .describe("Number of rows to return (default: 10, max: 100). Note: Pass n, not limit."),
  limit: z.unknown().optional().describe("Alias for n"),
  direction: z.unknown().optional().describe("Sort direction (default: desc)"),
  selectColumns: z
    .unknown()
    .optional()
    .describe("Columns to include (defaults to all except long text/blobs)"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsTopNSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    const rawN = obj["n"] ?? obj["limit"];
    const rawSelectCols = obj["selectColumns"];
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"],
      column: obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"],
      n: rawN !== undefined ? Number(rawN) : undefined,
      direction: typeof obj["direction"] === "string" ? obj["direction"].toLowerCase() : obj["direction"],
      selectColumns: typeof rawSelectCols === "string" ? rawSelectCols.split(",").map(s => s.trim()) : rawSelectCols,
      where: obj["where"] ?? obj["sql"] ?? obj["query"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    column: z.string().min(1, "column is required"),
    n: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100)).default(10),
    direction: z.enum(["asc", "desc"]).default("desc"),
    selectColumns: z.array(z.string()).optional(),
    where: z.string().optional(),
  })
);

export const StatsDistinctSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to get distinct values for. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum values to return (default: 100)"),
  n: z.unknown().optional().describe("Alias for limit"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsDistinctSchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    const rawLimit = obj["limit"] ?? obj["n"];
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"],
      column: obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"],
      limit: rawLimit !== undefined ? coerceStrictInt(rawLimit) : undefined,
      where: obj["where"] ?? obj["sql"] ?? obj["query"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    column: z.string().min(1, "column is required"),
    limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(100),
    where: z.string().optional(),
  })
);

export const StatsFrequencySchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z
    .string()
    .optional()
    .describe("Column to get frequency distribution for. Note: Pass column, not col."),
  col: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
  n: z.unknown().optional().describe("Alias for limit"),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsFrequencySchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    const rawLimit = obj["limit"] ?? obj["n"];
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"],
      column: obj["column"] ?? obj["col"] ?? obj["columnName"] ?? obj["fieldName"] ?? obj["c"],
      limit: rawLimit !== undefined ? coerceStrictInt(rawLimit) : undefined,
      where: obj["where"] ?? obj["sql"] ?? obj["query"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    column: z.string().min(1, "column is required"),
    limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(20),
    where: z.string().optional(),
  })
);

export const StatsSummarySchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name. Note: Pass table, not tableName."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  collection: z.string().optional().describe("Alias for table"),
  coll: z.string().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("Alias for columns"),
  col: z.unknown().optional().describe("Alias for columns"),
  columns: z
    .unknown()
    .optional()
    .describe(
      "Specific numeric columns to summarize (defaults to all numeric columns)",
    ),
  where: z.string().optional().describe("Filter condition. Note: Pass where, not sql or query."),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
});

export const StatsSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === null || typeof val !== "object") return val;
    const obj = isRecord(val) ? val : {};
    return {
      ...obj,
      table: obj["table"] ?? obj["tableName"] ?? obj["name"] ?? obj["tbl"] ?? obj["table_name"] ?? obj["collection"] ?? obj["coll"],
      columns: typeof obj["columns"] === "string" 
        ? obj["columns"].split(",").map((s: string) => s.trim()) 
        : (obj["columns"] ?? (typeof obj["column"] === "string" ? obj["column"].split(",").map((s: string) => s.trim()) : obj["column"]) ?? (typeof obj["col"] === "string" ? obj["col"].split(",").map((s: string) => s.trim()) : obj["col"])),
      where: obj["where"] ?? obj["sql"] ?? obj["query"],
    };
  },
  z.object({
    database: z.string().optional(),
    table: z.string().min(1, "table is required"),
    columns: z.array(z.string()).optional(),
    where: z.string().optional(),
  })
);
