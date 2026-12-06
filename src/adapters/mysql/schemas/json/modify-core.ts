import { z } from "zod";
import {
  preprocessJsonColumnParams,
  ensureJsonPath,
} from "../preprocess-utils.js";

const JSON_MODIFY_PATH_RE =
  /^\$((?:\.[a-zA-Z_$][a-zA-Z0-9_$]*)|(?:\."[^"]+")|(?:\[\s*\d+\s*\]))*$/;
const JSON_MODIFY_PATH_MSG =
  "Invalid JSON path expression (must start with $ and use valid path legs. Wildcards are not supported for modification)";

// --- JsonSet ---
export const JsonSetSchemaBase = z.object({
  table: z
    .unknown()
    .optional()
    .describe(
      "Table name (REQUIRED. Anti-Hallucination: Pass 'table', not 'tableName')",
    ),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  tbl: z.unknown().optional().describe("Alias for table"),
  table_name: z.unknown().optional().describe("Alias for table"),
  column: z
    .unknown()
    .optional()
    .describe(
      "JSON column name (REQUIRED. Anti-Hallucination: Pass 'column', not 'col' or 'columnName')",
    ),
  col: z.unknown().optional().describe("Alias for column"),
  columnName: z.unknown().optional().describe("Alias for column"),
  c: z.unknown().optional().describe("Alias for column"),
  path: z
    .unknown()
    .optional()
    .describe(
      "JSON path to set (REQUIRED. Anti-Hallucination: Pass 'path', not 'key')",
    ),
  key: z.unknown().optional().describe("Alias for path"),
  keys: z.unknown().optional().describe("Alias for path"),
  json_path: z.unknown().optional().describe("Alias for path"),
  jsonPath: z.unknown().optional().describe("Alias for path"),
  value: z
    .unknown()
    .optional()
    .describe(
      "Value to set (REQUIRED. Anti-Hallucination: Pass 'value', not 'val')",
    ),
  val: z.unknown().optional().describe("Alias for value"),
  data: z.unknown().optional().describe("Alias for value"),
  item: z.unknown().optional().describe("Alias for value"),
  element: z.unknown().optional().describe("Alias for value"),
  doc: z.unknown().optional().describe("Alias for value"),
  document: z.unknown().optional().describe("Alias for value"),
  content: z.unknown().optional().describe("Alias for value"),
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

function firstDefinedValue(...candidates: unknown[]): unknown {
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

export const JsonSetSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      path: z.string().max(512).regex(JSON_MODIFY_PATH_RE, JSON_MODIFY_PATH_MSG).optional(),
      value: z.unknown().optional(),
      val: z.unknown().optional(),
      data: z.unknown().optional(),
      item: z.unknown().optional(),
      element: z.unknown().optional(),
      doc: z.unknown().optional(),
      document: z.unknown().optional(),
      content: z.unknown().optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      condition: z.string().max(10_000).optional(),
      sql: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      columnName: z.string().max(64).optional(),
      id: z.unknown().optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? data.columnName ?? "",
    path: ensureJsonPath(data.path),
    value: firstDefinedValue(
      data.value,
      data.val,
      data.data,
      data.item,
      data.element,
      data.doc,
      data.document,
      data.content,
    ),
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
  .refine((data) => data.where !== "", {
    message: "where (or filter/condition alias) is required",
  })
  .refine((data) => data.path !== undefined && data.path !== "", {
    message: "path is required",
  })
  .refine((data) => data.value !== undefined, {
    message: "value is required",
  });

// --- JsonInsert ---
export const JsonInsertSchemaBase = JsonSetSchemaBase;
export const JsonInsertSchema = JsonSetSchema;

// --- JsonReplace ---
export const JsonReplaceSchemaBase = JsonSetSchemaBase;
export const JsonReplaceSchema = JsonSetSchema;
