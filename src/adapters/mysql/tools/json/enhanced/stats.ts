import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  JsonStatsSchema,
  JsonStatsSchemaBase,
  JsonStatsOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import {
  validateQualifiedIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
  validateWhereClause,
} from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { logger } from "../../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../../utils/log-sanitizer.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";

async function fetchTopJsonKeys(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  whereClause: string,
  sampleSize: number,
): Promise<{ keys: { key: string; count: number }[]; warning?: string }> {
  const topKeysQuery = `
    SELECT jt.key_name as key_name, COUNT(*) as count
    FROM (SELECT \`${column}\` FROM ${escapeQualifiedTable(table)} ${whereClause} LIMIT ${String(sampleSize)}) as sample,
    JSON_TABLE(JSON_KEYS(CASE WHEN JSON_VALID(sample.\`${column}\`) THEN sample.\`${column}\` ELSE '{}' END), '$[*]' COLUMNS (key_name VARCHAR(255) PATH '$')) as jt
    GROUP BY jt.key_name
    ORDER BY count DESC
    LIMIT 10
  `;
  try {
    const topKeysResult = await adapter.executeReadQuery(topKeysQuery);
    return {
      keys: (topKeysResult.rows ?? []).map((r) => ({
        key: String(r["key_name"]),
        count: toFiniteNumber(r["count"]) ?? 0,
      })),
    };
  } catch (err: unknown) {
    const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
    logger.warn("JSON top-keys analysis failed; omitting topKeys", {
      module: "TOOLS",
      operation: "fetchTopJsonKeys",
      error: message,
    });
    return {
      keys: [],
      warning: `Top JSON keys analysis unavailable: ${message}`,
    };
  }
}

async function executeJsonStats(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, where, sampleSize } = JsonStatsSchema.parse(params);

    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");
    if (where) {
      validateWhereClause(where);
    }

    const whereClause = where ? `WHERE (${where})` : "";
    const statsQuery = `
      SELECT 
          COUNT(*) as total_rows,
          SUM(is_null) as null_count,
          SUM(CASE WHEN is_null = 0 AND is_valid != 1 THEN 1 ELSE 0 END) as invalid_count,
          AVG(doc_len) as avg_length,
          MAX(doc_len) as max_length,
          MIN(doc_len) as min_length,
          AVG(doc_depth) as avg_depth,
          MAX(doc_depth) as max_depth,
          AVG(byte_len) as avg_size_bytes,
          MAX(byte_len) as max_size_bytes
      FROM (
        SELECT
          CASE WHEN col_val IS NULL THEN 1 ELSE 0 END AS is_null,
          is_valid,
          CASE WHEN is_valid = 1 THEN JSON_LENGTH(col_val) ELSE NULL END AS doc_len,
          CASE WHEN is_valid = 1 THEN JSON_DEPTH(col_val) ELSE NULL END AS doc_depth,
          LENGTH(col_val) AS byte_len
        FROM (
          SELECT \`${column}\` AS col_val, JSON_VALID(\`${column}\`) AS is_valid
          FROM ${escapeQualifiedTable(table)}
          ${whereClause}
          LIMIT ${String(sampleSize)}
        ) as raw_sample
      ) as sample
    `;

    const [result, topKeysResult] = await Promise.all([
      adapter.executeReadQuery(statsQuery),
      fetchTopJsonKeys(adapter, table, column, whereClause, sampleSize),
    ]);
    const row = result.rows?.[0];

    return withTokenEstimate({
      success: true,
      data: {
        totalSampled: toFiniteNumber(row?.["total_rows"]) ?? 0,
        nullCount: toFiniteNumber(row?.["null_count"]) ?? 0,
        invalidCount: toFiniteNumber(row?.["invalid_count"]) ?? 0,
        length: {
          avg: toFiniteNumber(row?.["avg_length"]) ?? 0,
          max: toFiniteNumber(row?.["max_length"]) ?? 0,
          min: toFiniteNumber(row?.["min_length"]) ?? 0,
        },
        depth: {
          avg: toFiniteNumber(row?.["avg_depth"]) ?? 0,
          max: toFiniteNumber(row?.["max_depth"]) ?? 0,
        },
        sizeBytes: {
          avg: toFiniteNumber(row?.["avg_size_bytes"]) ?? 0,
          max: toFiniteNumber(row?.["max_size_bytes"]) ?? 0,
        },
        sampleSize,
        topKeys: topKeysResult.keys,
        ...(topKeysResult.warning !== undefined
          ? { warnings: [sanitizeLogText(topKeysResult.warning)] }
          : {}),
      },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createJsonStatsTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_stats",
    title: "MySQL JSON Stats",
    description:
      "Analyze statistics for a JSON column including depth, size, and key frequency.",
    group: "json",
    inputSchema: JsonStatsSchemaBase,
    outputSchema: JsonStatsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeJsonStats(adapter, params),
  };
}
