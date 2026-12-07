import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  JsonNormalizeSchema,
  JsonNormalizeSchemaBase,
  JsonNormalizeOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import {
  validateQualifiedIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
  validateWhereClause,
} from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

async function executeJsonNormalize(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, where, limit } = JsonNormalizeSchema.parse(params);

    // Validate identifiers
    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");
    if (where) {
      validateWhereClause(where);
    }

    const whereClause = where ? `WHERE (${where})` : "";

    // Single-pass CTE sample + JSON_TABLE key/type aggregation (eliminates 21x table scan fanout)
    const normalizeQuery = `
      WITH sample AS (
        SELECT CASE WHEN JSON_VALID(\`${column}\`) THEN \`${column}\` ELSE '{}' END AS doc
        FROM ${escapeQualifiedTable(table)}
        ${whereClause}
        LIMIT ${String(limit)}
      )
      SELECT
        jt.key_name,
        JSON_TYPE(
          JSON_EXTRACT(
            s.doc,
            CONCAT('$."', REPLACE(REPLACE(jt.key_name, '\\\\', '\\\\\\\\'), '"', '\\\\"'), '"')
          )
        ) AS value_type,
        COUNT(*) AS count
      FROM sample s
      JOIN JSON_TABLE(
        JSON_KEYS(s.doc),
        '$[*]' COLUMNS (key_name VARCHAR(255) PATH '$')
      ) AS jt
      GROUP BY jt.key_name, value_type
    `;

    const result = await adapter.executeReadQuery(normalizeQuery);
    const keyTypeMap = new Map<string, Record<string, unknown>[]>();
    const uniqueKeys: string[] = [];

    for (const row of result.rows ?? []) {
      const keyName = row["key_name"];
      if (typeof keyName !== "string" || keyName.length === 0) continue;
      let types = keyTypeMap.get(keyName);
      if (!types) {
        types = [];
        keyTypeMap.set(keyName, types);
        uniqueKeys.push(keyName);
      }
      types.push({
        value_type: row["value_type"] ?? null,
        count: row["count"],
      });
    }

    const keyStats: Record<string, unknown>[] = uniqueKeys
      .slice(0, 20)
      .map((key) => ({
        key,
        types: keyTypeMap.get(key) ?? [],
      }));

    return withTokenEstimate({
      success: true,
      data: {
        uniqueKeys: uniqueKeys.slice(0, 100),
        keyCount: uniqueKeys.length,
        keyStats,
        truncated: uniqueKeys.length > 20,
      },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createJsonNormalizeTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_normalize",
    title: "MySQL JSON Normalize",
    description:
      "Normalize JSON column structure by extracting all unique keys across documents.",
    group: "json",
    inputSchema: JsonNormalizeSchemaBase,
    outputSchema: JsonNormalizeOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      executeJsonNormalize(adapter, params),
  };
}
