import { z } from "zod";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { preprocessJsonColumnParams, ensureJsonPath, isValidJsonPathSyntax } from "../preprocess-utils.js";

// --- JsonExtract ---
export const JsonExtractSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("JSON column name"),
  col: z.unknown().optional().describe("Alias for column"),
  columnName: z.unknown().optional().describe("Alias for column"),
  path: z.unknown().optional().describe("JSON path (e.g., $.name or $[0]. Anti-Hallucination: Pass 'path', not 'key')"),
  key: z.unknown().optional().describe("Alias for path"),
  keys: z.unknown().optional().describe("Alias for path"),
  where: z.unknown().optional().describe("WHERE clause for filtering rows"),
  filter: z.unknown().optional().describe("Alias for where"),
  query: z.unknown().optional().describe("Alias for where"),
  sql: z.unknown().optional().describe("Alias for where"),
  limit: z.unknown().optional().describe("Maximum rows to return"),
  idColumn: z.unknown().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
  id: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonExtractSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      columnName: z.string().max(64).optional(),
      path: z
        .string()
        .max(512)
        .regex(
          /^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\])|(?:\.\*)|(?:\[\s*\*\s*\])|(?:\*\*))*$/,
          "Invalid JSON path expression (must start with $ and use valid path legs)",
        )
        .refine(isValidJsonPathSyntax, "Invalid JSON path syntax")
        .optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      sql: z.string().max(10_000).optional(),
      limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).optional(),
      id: z.unknown().optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? data.columnName ?? "",
    path: ensureJsonPath(data.path),
    where: (data.where ?? data.filter ?? data.query ?? data.sql)?.trim(),
    limit: data.limit,
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  })
  .refine((data) => data.path !== undefined && data.path !== "", {
    message: "path is required",
  });

// --- JsonGet ---
export const JsonGetSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("JSON column name"),
  col: z.unknown().optional().describe("Alias for column"),
  columnName: z.unknown().optional().describe("Alias for column"),
  path: z.unknown().optional().describe("JSON path to extract (Anti-Hallucination: Pass 'path', not 'key')"),
  key: z.unknown().optional().describe("Alias for path"),
  keys: z.unknown().optional().describe("Alias for path"),
  where: z.unknown().optional().describe("WHERE clause to identify rows (REQUIRED. Anti-Hallucination: Pass 'where', not 'query' or 'sql')"),
  filter: z.unknown().optional().describe("Alias for where"),
  query: z.unknown().optional().describe("Alias for where"),
  sql: z.unknown().optional().describe("Alias for where"),
  idColumn: z.unknown().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
  id: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonGetSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      columnName: z.string().max(64).optional(),
      path: z
        .string()
        .max(512)
        .regex(
          /^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\])|(?:\.\*)|(?:\[\s*\*\s*\])|(?:\*\*))*$/,
          "Invalid JSON path expression (must start with $ and use valid path legs)",
        )
        .refine(isValidJsonPathSyntax, "Invalid JSON path syntax")
        .optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      sql: z.string().max(10_000).optional(),
      id: z.unknown().optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? data.columnName ?? "",
    path: ensureJsonPath(data.path),
    where: (data.where ?? data.filter ?? data.query ?? data.sql ?? "").trim(),
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  })
  .refine((data) => data.path !== undefined && data.path !== "", {
    message: "path is required",
  })
  .refine((data) => data.where !== "", {
    message: "where (or filter alias) is required",
  });

// --- JsonKeys ---
export const JsonKeysSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name (REQUIRED. Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("JSON column name (REQUIRED. Anti-Hallucination: Pass 'column', not 'col' or 'columnName')"),
  col: z.unknown().optional().describe("Alias for column"),
  columnName: z.unknown().optional().describe("Alias for column"),
  path: z.unknown().optional().describe("Optional JSON path (defaults to root. Anti-Hallucination: Pass 'path', not 'key' or 'keys')"),
  key: z.unknown().optional().describe("Alias for path"),
  keys: z.unknown().optional().describe("Alias for path"),
  where: z.unknown().optional().describe("Optional WHERE clause (Anti-Hallucination: Pass 'where', not 'filter' or 'query')"),
  filter: z.unknown().optional().describe("Alias for where"),
  query: z.unknown().optional().describe("Alias for where"),
  sql: z.unknown().optional().describe("Alias for where"),
  idColumn: z.unknown().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
  id: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonKeysSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      columnName: z.string().max(64).optional(),
      path: z.string().max(512).regex(/^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\]))*$/, "Invalid JSON path expression (must start with $ and use valid path legs. Wildcards are not supported)").optional(),
      key: z.string().max(512).optional(),
      keys: z.string().max(512).optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      sql: z.string().max(10_000).optional(),
      id: z.unknown().optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? data.columnName ?? "",
    path: ensureJsonPath(data.path ?? data.key ?? data.keys),
    where: (data.where ?? data.filter ?? data.query ?? data.sql)?.trim(),
  }))
  .refine(
    (data) =>
      data.path === undefined ||
      /^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\]))*$/.test(data.path),
    {
      message:
        "Invalid JSON path expression (must start with $ and use valid path legs. Wildcards are not supported)",
      path: ["path"],
    },
  )
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  });
