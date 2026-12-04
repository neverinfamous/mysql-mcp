import { ZodError } from "zod";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ValidationError } from "../../../../../types/index.js";
import {
  JsonIndexSuggestSchema,
  JsonIndexSuggestSchemaBase,
  JsonIndexSuggestOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import {
  validateQualifiedIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
} from "../../../../../utils/validators.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { toFiniteNumber } from "../../../../../utils/type-guards.js";

interface JsonIndexSuggestion {
  path: string;
  type: string;
  cardinality: number;
  indexDdl: string;
}

function buildJsonIndexSuggestion(
  table: string,
  column: string,
  key: string,
  jsonPath: string,
  valueType: string | undefined,
  cardinality: number,
): JsonIndexSuggestion {
  let dataType = "CHAR(255)";
  if (valueType === "INTEGER" || valueType === "BOOLEAN") dataType = "SIGNED";
  else if (valueType === "DOUBLE") dataType = "DOUBLE";

  const tableName = table.split(".").pop() || "tbl";
  const shortTableName = tableName.substring(0, 20);
  let cleanKey = key.replace(/[^a-zA-Z0-9_]/g, "").substring(0, 25);
  if (!cleanKey && key.length > 0) {
    cleanKey = key
      .split("")
      .map((c) => c.charCodeAt(0).toString(16))
      .join("")
      .substring(0, 8);
  }
  if (!cleanKey) {
    cleanKey = "empty";
  }
  const shortHash = Buffer.from(key)
    .toString("base64")
    .replace(/[^a-zA-Z0-9]/g, "")
    .substring(0, 6);
  cleanKey = `${cleanKey}_${shortHash}`;

  return {
    path: jsonPath,
    type: valueType ?? "UNKNOWN",
    cardinality,
    indexDdl: `ALTER TABLE ${escapeQualifiedTable(table)} ADD INDEX idx_${shortTableName}_${cleanKey} ((CAST(JSON_UNQUOTE(JSON_EXTRACT(\`${column}\`, '${jsonPath.replace(/\\/g, "\\\\").replace(/'/g, "''")}')) AS ${dataType})));`,
  };
}

async function analyzeJsonKeyCardinality(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  sampleSize: number,
  key: string,
): Promise<JsonIndexSuggestion | null> {
  const jsonPath = `$."${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const cardQuery = `
    SELECT 
        t.value_type,
        COUNT(DISTINCT t.val) as cardinality
    FROM (
        SELECT 
            JSON_TYPE(JSON_EXTRACT(\`sub\`.\`${column}\`, ?)) as value_type,
            JSON_EXTRACT(\`sub\`.\`${column}\`, ?) as val
        FROM (
            SELECT \`${column}\` 
            FROM ${escapeQualifiedTable(table)} 
            WHERE JSON_VALID(\`${column}\`) = 1
            LIMIT ${String(sampleSize)}
        ) as sub
        WHERE JSON_EXTRACT(\`sub\`.\`${column}\`, ?) IS NOT NULL
    ) as t
    GROUP BY t.value_type
    ORDER BY cardinality DESC
    LIMIT 1
  `;
  const cardResult = await adapter.executeReadQuery(cardQuery, [
    jsonPath,
    jsonPath,
    jsonPath,
  ]);
  const cardRow = cardResult.rows?.[0];
  const valueType =
    typeof cardRow?.["value_type"] === "string"
      ? cardRow["value_type"]
      : undefined;
  const cardinality = toFiniteNumber(cardRow?.["cardinality"]) ?? 0;

  if (cardinality <= 1) return null;
  return buildJsonIndexSuggestion(
    table,
    column,
    key,
    jsonPath,
    valueType,
    cardinality,
  );
}

async function executeJsonIndexSuggest(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, sampleSize } = JsonIndexSuggestSchema.parse(params);

    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");

    const keysQuery = `
      SELECT DISTINCT jt.key_name
      FROM (
          SELECT \`${column}\`
          FROM ${escapeQualifiedTable(table)}
          WHERE JSON_VALID(\`${column}\`) = 1
          LIMIT ${String(sampleSize)}
      ) as sub,
      JSON_TABLE(
          JSON_KEYS(sub.\`${column}\`),
          '$[*]' COLUMNS (key_name VARCHAR(255) PATH '$')
      ) as jt
    `;

    const keysResult = await adapter.executeReadQuery(keysQuery);
    const keys = (keysResult.rows ?? [])
      .map((r) => r["key_name"])
      .filter((k): k is string => typeof k === "string" && k.length > 0);

    if (keys.length === 0) {
      throw new ValidationError(
        `The target column contains no valid JSON objects to analyze.`,
      );
    }

    const rawSuggestions = await Promise.all(
      keys
        .slice(0, 10)
        .map((key) =>
          analyzeJsonKeyCardinality(adapter, table, column, sampleSize, key),
        ),
    );
    const suggestions = rawSuggestions
      .filter((s): s is JsonIndexSuggestion => s !== null)
      .sort((a, b) => b.cardinality - a.cardinality);

    return withTokenEstimate({
      success: true,
      data: {
        table,
        column,
        suggestions: suggestions.slice(0, 5),
        suggestion:
          "Indexes on high-cardinality paths provide the most benefit. Consider query patterns when creating indexes.",
      },
    });
  } catch (error: unknown) {
    if (error instanceof ZodError) {
      return formatHandlerErrorResponse(error);
    }
    if (error instanceof Error) {
      const msg = error.message;
      if (
        msg.includes("Invalid data type for JSON data") ||
        msg.includes("Invalid JSON text")
      ) {
        return formatHandlerErrorResponse(
          new ValidationError(
            `The target column contains invalid JSON or is not a JSON type.`,
          ),
        );
      }
    }
    return formatHandlerErrorResponse(error);
  }
}

export function createJsonIndexSuggestTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_json_index_suggest",
    title: "MySQL JSON Index Suggest",
    description:
      "Suggest functional indexes for frequently accessed JSON paths.",
    group: "json",
    inputSchema: JsonIndexSuggestSchemaBase,
    outputSchema: JsonIndexSuggestOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeJsonIndexSuggest(adapter, params),
  };
}
