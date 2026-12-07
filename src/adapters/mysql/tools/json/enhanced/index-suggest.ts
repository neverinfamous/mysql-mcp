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

function aggregateJsonIndexSuggestions(
  table: string,
  column: string,
  rows: Record<string, unknown>[],
): JsonIndexSuggestion[] {
  const bestByKey = new Map<string, { valueType: string | undefined; cardinality: number }>();
  for (const row of rows) {
    const key = row["key_name"];
    if (typeof key !== "string" || key.length === 0) continue;
    const cardinality = toFiniteNumber(row["cardinality"]) ?? 0;
    const valueType =
      typeof row["value_type"] === "string" ? row["value_type"] : undefined;
    const prev = bestByKey.get(key);
    if (!prev || cardinality > prev.cardinality) {
      bestByKey.set(key, { valueType, cardinality });
    }
  }

  const suggestions: JsonIndexSuggestion[] = [];
  for (const [key, stat] of bestByKey) {
    if (stat.cardinality <= 1) continue;
    const jsonPath = `$."${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    suggestions.push(
      buildJsonIndexSuggestion(
        table,
        column,
        key,
        jsonPath,
        stat.valueType,
        stat.cardinality,
      ),
    );
  }
  suggestions.sort((a, b) => b.cardinality - a.cardinality);
  return suggestions;
}

async function executeJsonIndexSuggest(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { table, column, sampleSize } = JsonIndexSuggestSchema.parse(params);

    validateQualifiedIdentifier(table, "table");
    validateIdentifier(column, "column");

    // Single-pass CTE scan + JSON_TABLE extraction (evaluates JSON_EXTRACT once per row/key)
    const suggestQuery = `
      WITH sample AS (
        SELECT \`${column}\` AS doc
        FROM ${escapeQualifiedTable(table)}
        WHERE JSON_VALID(\`${column}\`) = 1
        LIMIT ${String(sampleSize)}
      ),
      extracted AS (
        SELECT
          jt.key_name,
          JSON_EXTRACT(
            s.doc,
            CONCAT('$."', REPLACE(REPLACE(jt.key_name, '\\\\', '\\\\\\\\'), '"', '\\\\"'), '"')
          ) AS val
        FROM sample s
        JOIN JSON_TABLE(
          JSON_KEYS(s.doc),
          '$[*]' COLUMNS (key_name VARCHAR(255) PATH '$')
        ) AS jt
      )
      SELECT
        key_name,
        JSON_TYPE(val) AS value_type,
        COUNT(DISTINCT val) AS cardinality
      FROM extracted
      WHERE val IS NOT NULL
      GROUP BY key_name, value_type
    `;

    const result = await adapter.executeReadQuery(suggestQuery);
    const rows = result.rows ?? [];
    if (rows.length === 0) {
      throw new ValidationError(
        `The target column contains no valid JSON objects to analyze.`,
      );
    }

    const suggestions = aggregateJsonIndexSuggestions(table, column, rows);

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
