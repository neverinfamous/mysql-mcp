import { z } from "zod";
import {
  preprocessJsonColumnParams,
  ensureJsonPath,
} from "../preprocess-utils.js";
import { JsonSetSchema, JsonSetSchemaBase } from "./modify-core.js";

const JSON_REMOVE_PATH_RE =
  /^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\]))*$/;
const JSON_REMOVE_PATH_MSG =
  "Invalid JSON path expression (must start with $ and use valid path legs)";
const validatedKeyPath = z
  .string()
  .refine(
    (v) => JSON_REMOVE_PATH_RE.test(ensureJsonPath(v) ?? v),
    JSON_REMOVE_PATH_MSG,
  );

// --- JsonRemove ---
export const JsonRemoveSchemaBase = z.object({
  table: z
    .unknown()
    .optional()
    .describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  tbl: z.unknown().optional().describe("Alias for table"),
  table_name: z.unknown().optional().describe("Alias for table"),
  column: z.unknown().optional().describe("JSON column name"),
  col: z.unknown().optional().describe("Alias for column"),
  columnName: z.unknown().optional().describe("Alias for column"),
  c: z.unknown().optional().describe("Alias for column"),
  paths: z
    .unknown()
    .optional()
    .describe(
      "JSON paths to remove (Anti-Hallucination: Pass 'paths', not 'path' or 'keys')",
    ),
  path: z.unknown().optional().describe("Alias for single path to remove"),
  keys: z.unknown().optional().describe("Alias for paths"),
  key: z.unknown().optional().describe("Alias for single path to remove"),
  where: z
    .unknown()
    .optional()
    .describe(
      "WHERE clause to identify rows (REQUIRED. Anti-Hallucination: Pass 'where', not 'query' or 'sql')",
    ),
  filter: z.unknown().optional().describe("Alias for where"),
  condition: z.unknown().optional().describe("Alias for where"),
  query: z.unknown().optional().describe("Alias for where"),
  sql: z.unknown().optional().describe("Alias for where"),
  idColumn: z.unknown().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
  id: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonRemoveSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      column: z.string().optional(),
      col: z.string().optional(),
      paths: z
        .union([
          z.array(z.string().regex(JSON_REMOVE_PATH_RE, JSON_REMOVE_PATH_MSG)).max(100),
          z.string().regex(JSON_REMOVE_PATH_RE, JSON_REMOVE_PATH_MSG),
        ])
        .optional(),
      path: z.string().regex(JSON_REMOVE_PATH_RE, JSON_REMOVE_PATH_MSG).optional(),
      keys: z.union([z.array(validatedKeyPath).max(100), validatedKeyPath]).optional(),
      key: validatedKeyPath.optional(),
      where: z.string().optional(),
      filter: z.string().optional(),
      condition: z.string().optional(),
      sql: z.string().optional(),
      query: z.string().optional(),
      columnName: z.string().optional(),
      id: z.unknown().optional(),
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? data.columnName ?? "",
    paths: (
      (Array.isArray(data.paths)
        ? data.paths
        : data.paths
          ? [data.paths]
          : null) ??
      (Array.isArray(data.keys)
        ? data.keys
        : data.keys
          ? [data.keys]
          : null) ??
      (data.path ? [data.path] : data.key ? [data.key] : [])
    ).map((p) => ensureJsonPath(p ?? "") ?? ""),
    where: (
      data.where ??
      data.filter ??
      data.condition ??
      data.query ??
      data.sql ??
      ""
    ).trim(),
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  })
  .refine((data) => data.paths.length > 0, {
    message:
      "paths (or path alias) is required and must contain at least one element",
  })
  .refine((data) => data.paths.every((p) => JSON_REMOVE_PATH_RE.test(p)), {
    message: JSON_REMOVE_PATH_MSG,
  })
  .refine((data) => data.where !== "", {
    message: "where (or filter/condition alias) is required",
  });

// --- JsonArrayAppend ---
export const JsonArrayAppendSchemaBase = JsonSetSchemaBase;

export const JsonArrayAppendSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      column: z.string().optional(),
      col: z.string().optional(),
      path: z
        .string()
        .regex(
          JSON_REMOVE_PATH_RE,
          "Invalid JSON path expression (must start with $ and use valid path legs. Wildcards are not supported for modification)",
        )
        .optional(),
      key: validatedKeyPath.optional(),
      keys: validatedKeyPath.optional(),
      value: z.unknown().optional(),
      val: z.unknown().optional(),
      data: z.unknown().optional(),
      item: z.unknown().optional(),
      element: z.unknown().optional(),
      document: z.unknown().optional(),
      where: z.string().optional(),
      filter: z.string().optional(),
      condition: z.string().optional(),
      sql: z.string().optional(),
      query: z.string().optional(),
      columnName: z.string().optional(),
      id: z.unknown().optional(),
    }),
  )
  .transform((data) => {
    let resolvedValue: unknown;
    for (const k of ["value", "val", "data", "item", "element", "document"] as const) {
      if (data[k] !== undefined) {
        resolvedValue = data[k];
        break;
      }
    }
    return {
      table: data.table ?? data.tableName ?? data.name ?? "",
      column: data.column ?? data.col ?? data.columnName ?? "",
      path: ensureJsonPath(data.path ?? data.key ?? data.keys),
      value: resolvedValue,
      where: (
        data.where ??
        data.filter ??
        data.condition ??
        data.query ??
        data.sql ??
        ""
      ).trim(),
    };
  })
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    message: "column (or col alias) is required",
  })
  .refine((data) => data.where !== "", {
    message: "where (or filter/condition alias) is required",
  })
  .refine((data) => data.path !== undefined && data.path !== "", {
    message: "path is required",
  })
  .refine((data) => data.path !== undefined && JSON_REMOVE_PATH_RE.test(data.path), {
    message:
      "Invalid JSON path expression (must start with $ and use valid path legs. Wildcards are not supported for modification)",
  })
  .refine((data) => data.value !== undefined, {
    message: "value is required",
  });

// --- JsonUpdate ---
export const JsonUpdateSchemaBase = JsonSetSchemaBase;
export const JsonUpdateSchema = JsonSetSchema;
