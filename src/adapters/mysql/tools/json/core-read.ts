/**
 * MySQL JSON Tools - Read Operations (extract, contains, keys)
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { escape } from "mysql2";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import {
  JsonExtractSchema,
  JsonExtractSchemaBase,
  JsonExtractOutputSchema,
  JsonContainsSchema,
  JsonContainsSchemaBase,
  JsonContainsOutputSchema,
  JsonKeysSchema,
  JsonKeysSchemaBase,
  JsonKeysOutputSchema,
} from "../../schemas/index.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
  validateWhereClause,
} from "../../../../utils/validators.js";
import { READ_ONLY } from "../../../../utils/annotations.js";

/**
 * Validate and normalize a value for JSON storage.
 */
export function validateJsonString(value: unknown): string {
  if (typeof value === "string") {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(value);
    }
  }
  return JSON.stringify(value);
}

export function createJsonExtractTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_extract",
    title: "MySQL JSON Extract",
    description:
      "Extract values from JSON columns using JSON path expressions.",
    group: "json",
    inputSchema: JsonExtractSchemaBase,
    outputSchema: JsonExtractOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, where, limit } =
          JsonExtractSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        if (where) {
          validateWhereClause(where);
        }

        const safeCol = escapeIdentifier(column);
        let sql = `SELECT CASE WHEN JSON_VALID(\`${safeCol}\`) THEN JSON_EXTRACT(\`${safeCol}\`, ${escape(path)}) ELSE NULL END as extracted_value FROM ${escapeQualifiedTable(table)}`;
        if (where) {
          sql += ` WHERE (${where})`;
        }

        const appliedLimit = limit ?? 50;
        sql += ` LIMIT ${String(appliedLimit)}`;

        const result = await adapter.executeReadQuery(sql);
        return withTokenEstimate({
          success: true,
          data: { rows: result.rows ?? [], count: result.rows?.length ?? 0 },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_extract",
        });
      }
    },
  };
}

export function createJsonContainsTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_contains",
    title: "MySQL JSON Contains",
    description: "Find rows where JSON column contains a specified value.",
    group: "json",
    inputSchema: JsonContainsSchemaBase,
    outputSchema: JsonContainsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, value, path, where, limit, select } =
          JsonContainsSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        if (where) {
          validateWhereClause(where);
        }
        let selectClause = "*";
        if (select && select.length > 0) {
          for (const col of select) {
            validateIdentifier(col, "column");
          }
          selectClause = select.map((col) => `\`${escapeIdentifier(col)}\``).join(", ");
        }

        const jsonValue = validateJsonString(value);
        const safeCol = escapeIdentifier(column);
        const whereClause = where ? ` AND (${where})` : "";
        const limitClause = ` LIMIT ${String(limit ?? 50)}`;

        const sql = path
          ? `SELECT ${selectClause} FROM ${escapeQualifiedTable(table)} WHERE JSON_VALID(\`${safeCol}\`) = 1 AND JSON_CONTAINS(\`${safeCol}\`, ${escape(jsonValue)}, ${escape(path)})${whereClause}${limitClause}`
          : `SELECT ${selectClause} FROM ${escapeQualifiedTable(table)} WHERE JSON_VALID(\`${safeCol}\`) = 1 AND JSON_CONTAINS(\`${safeCol}\`, ${escape(jsonValue)})${whereClause}${limitClause}`;

        const result = await adapter.executeReadQuery(sql);
        return withTokenEstimate({
          success: true,
          data: {
            rows: result.rows ?? [],
            count: result.rows?.length ?? 0,
          },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_contains",
        });
      }
    },
  };
}

export function createJsonKeysTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_keys",
    title: "MySQL JSON Keys",
    description: "Get the keys of a JSON object at the specified path.",
    group: "json",
    inputSchema: JsonKeysSchemaBase,
    outputSchema: JsonKeysOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, where } = JsonKeysSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        if (where) {
          validateWhereClause(where);
        }

        const jsonPath = path ?? "$";
        const safeCol = escapeIdentifier(column);
        const userWhere = where ? ` AND (${where})` : "";

        const sql = `SELECT json_keys FROM (SELECT JSON_KEYS(\`${safeCol}\`, ${escape(jsonPath)}) as json_keys FROM ${escapeQualifiedTable(table)} WHERE JSON_VALID(\`${safeCol}\`) = 1${userWhere}) AS _jk WHERE json_keys IS NOT NULL LIMIT 1`;

        const result = await adapter.executeReadQuery(sql);

        let keys: string[] | null = null;
        let suggestion: string | undefined;

        const rawKeys = result.rows?.[0]?.["json_keys"];
        if (rawKeys !== undefined && rawKeys !== null) {
          if (typeof rawKeys === "string") {
            const parsed = JSON.parse(rawKeys) as unknown;
            if (Array.isArray(parsed)) {
              keys = parsed.map(String);
            }
          } else if (Array.isArray(rawKeys)) {
            keys = rawKeys.map(String);
          }
        } else {
          suggestion =
            "No rows matched the WHERE clause or no rows contained a valid JSON object at the specified path";
        }

        return withTokenEstimate({
          success: true,
          data: { keys, suggestion },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_keys",
        });
      }
    },
  };
}
