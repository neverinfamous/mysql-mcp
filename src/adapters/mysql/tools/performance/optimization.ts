/**
 * MySQL Performance Tools - Optimization
 *
 * Query optimization and index tools.
 * Re-exports createOptimizerTraceTool from ./optimizer-trace.js.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  ForceIndexSchema,
  ForceIndexSchemaBase,
  preprocessQueryOnlyParams,
  QueryRewriteOutputSchema,
  ForceIndexOutputSchema,
} from "../../schemas/index.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/modules/errors.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { escapeIdentifier } from "../../../../utils/validators.js";

export { createOptimizerTraceTool } from "./optimizer-trace.js";

const MASK_SQL_COMMENTS_AND_STRINGS_RE =
  /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|--[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\//g;

const MAX_FORCE_INDEX_REGEX_CACHE = 64;
const forceIndexPatternCache = new Map<string, RegExp>();

function getForceIndexPattern(table: string): RegExp {
  const cached = forceIndexPatternCache.get(table);
  if (cached !== undefined) {
    cached.lastIndex = 0;
    return cached;
  }
  const tableParts = table.split(".");
  const tableMatchExpr =
    tableParts.length === 2 && tableParts[0] && tableParts[1]
      ? `\`?${escapeRegExp(tableParts[0])}\`?\\.\`?${escapeRegExp(tableParts[1])}\`?`
      : `(?:(?:[a-zA-Z0-9_$\`]+\\.)?)\`?${escapeRegExp(table)}\`?`;
  const pattern = new RegExp(
    `((?:FROM|JOIN|UPDATE|,)\\s+${tableMatchExpr}(?:\\s+(?:AS\\s+)?(?!(?:WHERE|JOIN|INNER|LEFT|RIGHT|CROSS|ON|GROUP|ORDER|HAVING|LIMIT|SET|FORCE|USE|IGNORE|PARTITION|FOR|LOCK|INTO|VALUES|UNION|EXCEPT|INTERSECT)\\b)[a-zA-Z0-9_$\`]+)?)(?=\\s|,|;|\\)|$)`,
    "ig",
  );
  if (forceIndexPatternCache.size >= MAX_FORCE_INDEX_REGEX_CACHE) {
    const oldest = forceIndexPatternCache.keys().next().value;
    if (oldest !== undefined) forceIndexPatternCache.delete(oldest);
  }
  forceIndexPatternCache.set(table, pattern);
  return pattern;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function analyzeQueryHeuristics(query: string): string[] {
  const suggestions: string[] = [];
  MASK_SQL_COMMENTS_AND_STRINGS_RE.lastIndex = 0;
  const maskedQuery = query.replace(MASK_SQL_COMMENTS_AND_STRINGS_RE, (m) =>
    " ".repeat(m.length),
  );
  const upperQuery = maskedQuery.toUpperCase();

  if (upperQuery.includes("SELECT *")) {
    suggestions.push(
      "Consider selecting only needed columns instead of SELECT *",
    );
  }
  if (!upperQuery.includes("LIMIT") && upperQuery.includes("SELECT")) {
    suggestions.push("Consider adding LIMIT to prevent large result sets");
  }
  if (upperQuery.includes("LIKE")) {
    let hasLeadingWildcardLike = false;
    MASK_SQL_COMMENTS_AND_STRINGS_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MASK_SQL_COMMENTS_AND_STRINGS_RE.exec(query)) !== null) {
      const tok = m[0];
      if ((tok.startsWith("'") || tok.startsWith('"')) && tok.slice(1).startsWith("%")) {
        const before = maskedQuery.slice(0, m.index).trimEnd().toUpperCase();
        if (/\bLIKE$/.test(before)) {
          hasLeadingWildcardLike = true;
          break;
        }
      }
    }
    if (hasLeadingWildcardLike) {
      suggestions.push(
        "Leading wildcard in LIKE prevents index usage; consider FULLTEXT search",
      );
    }
  }
  const whereMatch = /WHERE\s+(.+?)(?:ORDER BY|GROUP BY|LIMIT|$)/is.exec(
    upperQuery,
  );
  if (whereMatch?.[1] && /\bOR\b/i.test(whereMatch[1])) {
    suggestions.push(
      "OR conditions may prevent index usage; consider UNION instead",
    );
  }
  if (upperQuery.includes("ORDER BY") && !upperQuery.includes("LIMIT")) {
    suggestions.push("ORDER BY without LIMIT may cause full table sort");
  }
  if (
    upperQuery.includes("NOT IN") ||
    upperQuery.includes("NOT EXISTS")
  ) {
    suggestions.push(
      "NOT IN/NOT EXISTS can be slow; consider LEFT JOIN with NULL check",
    );
  }
  if (upperQuery.includes(" IN (SELECT")) {
    suggestions.push(
      "IN (SELECT ...) subqueries can often be rewritten as JOINs for better performance",
    );
  }
  if (upperQuery.includes(" JOIN ")) {
    suggestions.push(
      "Ensure foreign keys or indexes exist on all JOIN conditions",
    );
  }
  return suggestions;
}

const QueryRewriteSchemaBase = z
  .object({
    query: z
      .string()
      .max(100_000)
      .optional()
      .describe("SQL query to analyze for optimization"),
    sql: z.string().max(100_000).optional().describe("Alias for query"),
    queries: z
      .array(z.string().max(100_000))
      .max(20)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass an array of queries. This tool expects a single query string in the `query` field.",
      ),
    table: z
      .string()
      .max(130)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query.",
      ),
    tableName: z
      .string()
      .max(130)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query.",
      ),
    schema: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database.",
      ),
    database: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database.",
      ),
    db: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database.",
      ),
  })
  .strict();

const QueryRewriteSchema = z
  .preprocess(
    (data: unknown) => {
      const processed = preprocessQueryOnlyParams(data);
      if (typeof processed !== "object" || processed === null) return processed;
      const record: Record<string, unknown> = isRecord(processed) ? { ...processed } : {};
      const resolvedTable = record["table"] ?? record["tableName"];
      if (resolvedTable !== undefined) record["table"] = resolvedTable;
      else Reflect.deleteProperty(record, "table");
      if (record["query"] === undefined) Reflect.deleteProperty(record, "query");
      return record;
    },
    z
      .object({
        query: z.string().max(100_000).optional(),
        sql: z.string().max(100_000).optional(),
        queries: z.array(z.string().max(100_000)).max(20).optional(),
        table: z.string().max(130).optional(),
        tableName: z.string().max(130).optional(),
        schema: z.string().max(64).optional(),
        database: z.string().max(64).optional(),
        db: z.string().max(64).optional(),
      })
      .strict()
      .refine((data) => !data.schema && !data.database && !data.db, {
        error:
          "Anti-Hallucination Hint: mysql_query_rewrite executes against the current database. It does NOT accept a schema, database, or db string.",
      })
      .refine((data) => !data.queries, {
        error:
          "Anti-Hallucination Hint: mysql_query_rewrite expects a single query string in the `query` field. It does NOT accept an array of queries.",
      }),
  )
  .transform((data) => ({
    query: data.query ?? data.sql ?? "",
    ...(data.table !== undefined ? { table: data.table } : {}),
  }))
  .refine((data) => !data.table, {
    error:
      "Anti-Hallucination Hint: mysql_query_rewrite expects a query, not a table name.",
  })
  .refine((data) => data.query !== "", {
    error: "query (or sql alias) is required",
  })
  .refine(
    (data) =>
      /^\s*(SELECT|WITH|UPDATE|DELETE|INSERT|REPLACE)\b/i.test(data.query),
    {
      error:
        "Anti-Hallucination Hint: Query rewrite only supports DML queries (SELECT, WITH, UPDATE, DELETE, INSERT, REPLACE).",
    },
  );

async function executeQueryRewrite(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { query } = QueryRewriteSchema.parse(params);
    const suggestions = analyzeQueryHeuristics(query);

    let explainResult: unknown = null;
    try {
      const result = await adapter.executeReadQuery(
        `EXPLAIN FORMAT=JSON ${query}`,
      );
      const explainStr = result.rows?.[0]?.["EXPLAIN"];
      if (typeof explainStr === "string") {
        explainResult = JSON.parse(explainStr);
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("--super-read-only")) {
        suggestions.push(
          "EXPLAIN for DML queries (UPDATE/DELETE/INSERT) is blocked by super_read_only. Query analysis is limited to heuristic suggestions.",
        );
      } else {
        throw err;
      }
    }

    return withTokenEstimate({
      success: true,
      data: {
        originalQuery: query,
        rewrittenQuery: query,
        suggestions,
        explainPlan: explainResult,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

/**
 * Analyze a SQL query and suggest optimizations alongside its JSON EXPLAIN plan.
 */
export function createQueryRewriteTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_query_rewrite",
    title: "MySQL Query Rewrite",
    description: "Analyze a query and suggest optimizations.",
    group: "optimization",
    inputSchema: QueryRewriteSchemaBase,
    outputSchema: QueryRewriteOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeQueryRewrite(adapter, params),
  };
}

async function handleForceIndex(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, query, indexName } = ForceIndexSchema.parse(params);
    // Validate table existence before querying index metadata
    const tableInfo = await adapter.describeTable(table);
    if (!tableInfo.columns || tableInfo.columns.length === 0) {
      throw new ValidationError(`Table '${table}' does not exist`);
    }

    const indexes = await adapter.getTableIndexes(table);
    if (!indexes.some((idx) => idx.name === indexName)) {
      throw new ValidationError(
        `Index '${indexName}' not found on table '${table}'`,
      );
    }

    const targetPattern = getForceIndexPattern(table);
    // [INVARIANT]: Partition SQL into code vs literal/comment segments and reset /g lastIndex so FORCE INDEX never injects into strings/comments.
    MASK_SQL_COMMENTS_AND_STRINGS_RE.lastIndex = 0;
    const segments: { start: number; end: number; code: boolean }[] = [];
    let cursor = 0;
    let m: RegExpExecArray | null;
    while ((m = MASK_SQL_COMMENTS_AND_STRINGS_RE.exec(query)) !== null) {
      if (m.index > cursor) segments.push({ start: cursor, end: m.index, code: true });
      segments.push({ start: m.index, end: m.index + m[0].length, code: false });
      cursor = m.index + m[0].length;
    }
    if (cursor < query.length) segments.push({ start: cursor, end: query.length, code: true });

    const escapedIndexName = escapeIdentifier(indexName);
    let matched = false;
    const rewritten = segments
      .map((seg) => {
        const slice = query.slice(seg.start, seg.end);
        if (!seg.code) return slice;
        targetPattern.lastIndex = 0;
        return slice.replace(targetPattern, (_, p1: string) => {
          matched = true;
          return `${p1} FORCE INDEX (\`${escapedIndexName}\`)`;
        });
      })
      .join("");
    if (!matched) {
      throw new ValidationError(
        `Table '${table}' not found in query FROM/JOIN/UPDATE clause`,
        undefined,
        {
          suggestion: `Ensure the table '${table}' is referenced in the query's FROM, JOIN, or UPDATE clause.`,
        },
      );
    }
    return withTokenEstimate({
      success: true,
      data: {
        originalQuery: query,
        rewrittenQuery: rewritten,
        hint: `FORCE INDEX (\`${escapedIndexName}\`)`,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

/**
 * Rewrite a SQL query to add a FORCE INDEX hint on the specified table.
 */
export function createForceIndexTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_force_index",
    title: "MySQL Force Index",
    description: "Generate a query with FORCE INDEX hint.",
    group: "optimization",
    inputSchema: ForceIndexSchemaBase,
    outputSchema: ForceIndexOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleForceIndex(adapter, params),
  };
}
