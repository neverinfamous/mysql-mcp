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
    const message = err instanceof Error ? err.message : String(err);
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

    const whereClause = where ? `WHERE ${where}` : "";
    const statsQuery = `
      SELECT 
          COUNT(*) as total_rows,
          SUM(CASE WHEN \`${column}\` IS NULL THEN 1 ELSE 0 END) as null_count,
          SUM(CASE WHEN \`${column}\` IS NOT NULL AND JSON_VALID(\`${column}\`) != 1 THEN 1 ELSE 0 END) as invalid_count,
          AVG(CASE WHEN JSON_VALID(\`${column}\`) THEN JSON_LENGTH(\`${column}\`) ELSE NULL END) as avg_length,
          MAX(CASE WHEN JSON_VALID(\`${column}\`) THEN JSON_LENGTH(\`${column}\`) ELSE NULL END) as max_length,
          MIN(CASE WHEN JSON_VALID(\`${column}\`) THEN JSON_LENGTH(\`${column}\`) ELSE NULL END) as min_length,
          AVG(CASE WHEN JSON_VALID(\`${column}\`) THEN JSON_DEPTH(\`${column}\`) ELSE NULL END) as avg_depth,
          MAX(CASE WHEN JSON_VALID(\`${column}\`) THEN JSON_DEPTH(\`${column}\`) ELSE NULL END) as max_depth,
          AVG(LENGTH(\`${column}\`)) as avg_size_bytes,
          MAX(LENGTH(\`${column}\`)) as max_size_bytes
      FROM (SELECT \`${column}\` FROM ${escapeQualifiedTable(table)} ${whereClause} LIMIT ${String(sampleSize)}) as sample
    `;

    const result = await adapter.executeReadQuery(statsQuery);
    const row = result.rows?.[0];
    const topKeysResult = await fetchTopJsonKeys(
      adapter,
      table,
      column,
      whereClause,
      sampleSize,
    );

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
          ? { warnings: [topKeysResult.warning] }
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
