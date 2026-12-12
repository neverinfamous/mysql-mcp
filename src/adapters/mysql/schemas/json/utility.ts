import { z } from "zod";
import { preprocessJsonColumnParams } from "../preprocess-utils.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

// --- JsonNormalize ---
export const JsonNormalizeSchemaBase = z.object({
  table: z.string().optional().describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName'). Note: This tool normalizes an existing JSON column in a table, it does not normalize raw JSON strings."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("JSON column name (Anti-Hallucination: Pass 'column', not 'col')"),
  col: z.string().optional().describe("Alias for column"),
  where: z.string().optional().describe("WHERE clause (Anti-Hallucination: Pass 'where', not 'filter')"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z.unknown().optional().describe("Maximum rows to process"),
  idColumn: z.string().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonNormalizeSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).default(100),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? "",
    where: (data.where ?? data.filter)?.trim(),
    limit: data.limit,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or col alias) is required",
  });

// --- JsonStats ---
export const JsonStatsSchemaBase = z.object({
  table: z.string().optional().describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("JSON column name (Anti-Hallucination: Pass 'column', not 'col')"),
  col: z.string().optional().describe("Alias for column"),
  where: z.string().optional().describe("Optional WHERE clause (Anti-Hallucination: Pass 'where', not 'filter' or 'query')"),
  filter: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  sampleSize: z.unknown().optional().describe("Sample size for statistics"),
  idColumn: z.string().optional().describe("Alias for where (used with rowId)"),
  rowId: z.unknown().optional().describe("Alias for where (used with idColumn)"),
});

export const JsonStatsSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      where: z.string().max(10_000).optional(),
      filter: z.string().max(10_000).optional(),
      query: z.string().max(10_000).optional(),
      sql: z.string().max(10_000).optional(),
      sampleSize: z.preprocess(coerceStrictInt, z.number().int().positive().max(10000)).default(1000),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? "",
    where: (data.where ?? data.filter ?? data.query ?? data.sql)?.trim(),
    sampleSize: data.sampleSize,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or col alias) is required",
  });

// --- JsonIndexSuggest ---
export const JsonIndexSuggestSchemaBase = z.object({
  table: z.string().optional().describe("Table name (Anti-Hallucination: Pass 'table', not 'tableName')"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("JSON column name (Anti-Hallucination: Pass 'column', not 'col')"),
  col: z.string().optional().describe("Alias for column"),
  sampleSize: z.unknown().optional().describe("Sample size to analyze"),
});

export const JsonIndexSuggestSchema = z
  .preprocess(
    preprocessJsonColumnParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      column: z.string().max(64).optional(),
      col: z.string().max(64).optional(),
      sampleSize: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(100),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    column: data.column ?? data.col ?? "",
    sampleSize: data.sampleSize,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or col alias) is required",
  });

// --- JsonValidate (no table/column — no aliases needed) ---
export const JsonValidateSchemaBase = z.object({
  value: z.unknown().optional().describe("JSON string to validate (Anti-Hallucination: Pass 'value', not 'json' or 'data')"),
  json: z.unknown().optional().describe("Alias for value"),
  data: z.unknown().optional().describe("Alias for value"),
  document: z.unknown().optional().describe("Alias for value"),
  jsonString: z.unknown().optional().describe("Alias for value"),
  content: z.unknown().optional().describe("Alias for value"),
  text: z.unknown().optional().describe("Alias for value"),
});

const MAX_BOUNDED_JSON_BYTES = 1_000_000;

function isWithinBoundedJsonSize(val: unknown): boolean {
  if (typeof val === "string") {
    return val.length <= MAX_BOUNDED_JSON_BYTES;
  }
  if (val === undefined) return true;
  try {
    const serialized = JSON.stringify(val);
    if (typeof serialized !== "string") return true;
    return Buffer.byteLength(serialized, "utf8") <= MAX_BOUNDED_JSON_BYTES;
  } catch {
    return false;
  }
}

const boundedJsonInput = z
  .unknown()
  .refine(
    isWithinBoundedJsonSize,
    "JSON payload exceeds maximum serialized size of 1,000,000 bytes",
  );

export const JsonValidateSchema = z
  .object({
    value: boundedJsonInput.optional(),
    json: boundedJsonInput.optional(),
    data: boundedJsonInput.optional(),
    document: boundedJsonInput.optional(),
    jsonString: boundedJsonInput.optional(),
    content: boundedJsonInput.optional(),
    text: boundedJsonInput.optional(),
  })
  .strict()
  .transform((data) => ({
    value: data.value !== undefined ? data.value : 
           data.json !== undefined ? data.json : 
           data.data !== undefined ? data.data : 
           data.document !== undefined ? data.document : 
           data.jsonString !== undefined ? data.jsonString :
           data.content !== undefined ? data.content :
           data.text,
  }))
  .refine((data) => data.value !== undefined, {
    error: "value is required",
  });

// --- JsonMerge ---
export const JsonMergeSchemaBase = z.object({
  json1: z.unknown().optional().describe("First JSON document (Anti-Hallucination: Pass 'json1', not 'doc1' or 'target'). Note: This tool merges two raw JSON documents in-memory. It does NOT update database tables. Use mysql_json_update or mysql_json_set to update a table."),
  doc1: z.unknown().optional().describe("Alias for json1"),
  target: z.unknown().optional().describe("Alias for json1"),
  json2: z.unknown().optional().describe("Second JSON document (Anti-Hallucination: Pass 'json2', not 'doc2' or 'source')"),
  doc2: z.unknown().optional().describe("Alias for json2"),
  source: z.unknown().optional().describe("Alias for json2"),
  patch: z.unknown().optional().describe("Alias for json2"),
  mode: z.string().optional().describe("Merge mode: patch (RFC 7396) or preserve (array merge)"),
});

// --- JsonDiff ---
export const JsonDiffSchemaBase = z.object({
  json1: z.unknown().optional().describe("First JSON document (Anti-Hallucination: Pass 'json1', not 'doc1' or 'target'). Note: This tool compares two raw JSON documents, it does NOT compare database rows."),
  doc1: z.unknown().optional().describe("Alias for json1"),
  target: z.unknown().optional().describe("Alias for json1"),
  json2: z.unknown().optional().describe("Second JSON document (Anti-Hallucination: Pass 'json2', not 'doc2' or 'source')"),
  doc2: z.unknown().optional().describe("Alias for json2"),
  source: z.unknown().optional().describe("Alias for json2"),
});

const JSON_PARSE_ERROR = Symbol("JSON_PARSE_ERROR");

function safeParseJsonString(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return JSON_PARSE_ERROR;
  }
}

function safeJsonStringify(val: unknown): string | null {
  try {
    const serialized = JSON.stringify(val);
    return typeof serialized === "string" ? serialized : null;
  } catch {
    return null;
  }
}

export const JsonMergeSchema = z
  .object({
    json1: boundedJsonInput.optional().describe("First JSON document"),
    doc1: boundedJsonInput.optional().describe("Alias for json1"),
    target: boundedJsonInput.optional().describe("Alias for json1"),
    json2: boundedJsonInput.optional().describe("Second JSON document"),
    doc2: boundedJsonInput.optional().describe("Alias for json2"),
    source: boundedJsonInput.optional().describe("Alias for json2"),
    patch: boundedJsonInput.optional().describe("Alias for json2"),
    mode: z
      .enum(["patch", "preserve"])
      .default("patch")
      .describe("Merge mode: patch (RFC 7396) or preserve (array merge)"),
  })
  .strict()
  .transform((data) => {
    const val1 = data.json1 !== undefined ? data.json1 : data.doc1 !== undefined ? data.doc1 : data.target;
    const val2 = data.json2 !== undefined ? data.json2 : data.doc2 !== undefined ? data.doc2 : data.source !== undefined ? data.source : data.patch;
    const str1 = typeof val1 === "string" ? val1 : safeJsonStringify(val1);
    const str2 = typeof val2 === "string" ? val2 : safeJsonStringify(val2);
    return {
      json1: str1 ?? "",
      json2: str2 ?? "",
      mode: data.mode,
      _raw1: val1,
      _raw2: val2,
      _parsed1: typeof val1 === "string" ? safeParseJsonString(val1) : str1 === null ? JSON_PARSE_ERROR : val1,
      _parsed2: typeof val2 === "string" ? safeParseJsonString(val2) : str2 === null ? JSON_PARSE_ERROR : val2,
    };
  })
  .superRefine((data, ctx) => {
    if (data._raw1 === undefined) {
      ctx.addIssue({ code: "custom", message: "json1 (or doc1 alias) is required" });
    } else if (data._parsed1 === JSON_PARSE_ERROR) {
      ctx.addIssue({ code: "custom", message: "json1 must be a valid JSON string or object" });
    }
    if (data._raw2 === undefined) {
      ctx.addIssue({ code: "custom", message: "json2 (or doc2 alias) is required" });
    } else if (data._parsed2 === JSON_PARSE_ERROR) {
      ctx.addIssue({ code: "custom", message: "json2 must be a valid JSON string or object" });
    }
  });

export const JsonDiffSchema = z
  .object({
    json1: boundedJsonInput.optional().describe("First JSON document"),
    doc1: boundedJsonInput.optional().describe("Alias for json1"),
    target: boundedJsonInput.optional().describe("Alias for json1"),
    json2: boundedJsonInput.optional().describe("Second JSON document"),
    doc2: boundedJsonInput.optional().describe("Alias for json2"),
    source: boundedJsonInput.optional().describe("Alias for json2"),
  })
  .strict()
  .transform((data) => {
    const val1 = data.json1 !== undefined ? data.json1 : data.doc1 !== undefined ? data.doc1 : data.target;
    const val2 = data.json2 !== undefined ? data.json2 : data.doc2 !== undefined ? data.doc2 : data.source;
    const str1 = typeof val1 === "string" ? val1 : safeJsonStringify(val1);
    const str2 = typeof val2 === "string" ? val2 : safeJsonStringify(val2);
    return {
      json1: str1 ?? "",
      json2: str2 ?? "",
      parsed1: typeof val1 === "string" ? safeParseJsonString(val1) : str1 === null ? JSON_PARSE_ERROR : val1,
      parsed2: typeof val2 === "string" ? safeParseJsonString(val2) : str2 === null ? JSON_PARSE_ERROR : val2,
      _raw1: val1,
      _raw2: val2,
    };
  })
  .superRefine((data, ctx) => {
    if (data._raw1 === undefined) {
      ctx.addIssue({ code: "custom", message: "json1 (or doc1 alias) is required" });
    } else if (data.parsed1 === JSON_PARSE_ERROR) {
      ctx.addIssue({ code: "custom", message: "json1 must be a valid JSON string or object" });
    }
    if (data._raw2 === undefined) {
      ctx.addIssue({ code: "custom", message: "json2 (or doc2 alias) is required" });
    } else if (data.parsed2 === JSON_PARSE_ERROR) {
      ctx.addIssue({ code: "custom", message: "json2 must be a valid JSON string or object" });
    }
  });

