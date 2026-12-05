/**
 * MySQL JSON Tools - Write Operations (set, insert, replace, remove, array append)
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { escape } from "mysql2";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import {
  JsonSetSchema,
  JsonSetSchemaBase,
  JsonSetOutputSchema,
  JsonInsertSchema,
  JsonInsertSchemaBase,
  JsonInsertOutputSchema,
  JsonReplaceSchema,
  JsonReplaceSchemaBase,
  JsonReplaceOutputSchema,
  JsonRemoveSchema,
  JsonRemoveSchemaBase,
  JsonRemoveOutputSchema,
  JsonArrayAppendSchema,
  JsonArrayAppendSchemaBase,
  JsonArrayAppendOutputSchema,
} from "../../schemas/index.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  validateIdentifier,
  validateQualifiedIdentifier,
  validateWhereClause,
} from "../../../../utils/validators.js";
import { WRITE } from "../../../../utils/annotations.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { validateJsonString } from "./core-read.js";

async function checkJsonPaths(
  adapter: MySQLAdapter,
  table: string,
  column: string,
  where: string,
  escapedPathArgs: string,
): Promise<{ existingPaths: number; totalRows: number; hasCheckRow: boolean }> {
  const safeCol = escapeIdentifier(column);
  const checkSql = `SELECT SUM(CASE WHEN JSON_VALID(CAST(\`${safeCol}\` AS CHAR)) THEN JSON_CONTAINS_PATH(CAST(\`${safeCol}\` AS CHAR), 'one', ${escapedPathArgs}) ELSE 0 END) as existing_paths, COUNT(*) as total_rows FROM ${escapeQualifiedTable(table)} WHERE ${where}`;
  const checkResult = await adapter.executeReadQuery(checkSql);
  const firstRow = checkResult.rows?.[0];
  return {
    existingPaths: toFiniteNumber(firstRow?.["existing_paths"]) ?? 0,
    totalRows: toFiniteNumber(firstRow?.["total_rows"]) ?? 0,
    hasCheckRow: firstRow?.["total_rows"] !== undefined,
  };
}

function buildPathMutationResponse(
  totalRows: number,
  rowsAffected: number,
  unchanged: boolean,
  unchangedSuggestion: string,
): unknown {
  if (totalRows === 0) {
    return withTokenEstimate({
      success: true as const,
      data: {
        rowsAffected: 0,
        changed: false,
        suggestion: "No rows matched the WHERE clause",
      },
    });
  }
  if (unchanged) {
    return withTokenEstimate({
      success: true as const,
      data: {
        rowsAffected,
        changed: false,
        suggestion: unchangedSuggestion,
      },
    });
  }
  return withTokenEstimate({
    success: true as const,
    data: {
      rowsAffected,
      changed: true,
    },
  });
}

export function createJsonSetTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_set",
    title: "MySQL JSON Set",
    description: "Set or update values in JSON columns at specified paths.",
    group: "json",
    inputSchema: JsonSetSchemaBase,
    outputSchema: JsonSetOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, value, where } = JsonSetSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        validateWhereClause(where);

        const safeCol = escapeIdentifier(column);
        const jsonValue = validateJsonString(value);
        const sql = `UPDATE ${escapeQualifiedTable(table)} SET \`${safeCol}\` = JSON_SET(COALESCE(\`${safeCol}\`, '{}'), ${escape(path)}, CAST(CONVERT(${escape(jsonValue)} USING utf8mb4) AS JSON)) WHERE ${where}`;

        const result = await adapter.executeWriteQuery(sql);
        return withTokenEstimate({
          success: true,
          data: { rowsAffected: result.rowsAffected ?? 0 },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_set",
        });
      }
    },
  };
}

export function createJsonInsertTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_insert",
    title: "MySQL JSON Insert",
    description:
      "Insert values into JSON columns only if the path does not exist.",
    group: "json",
    inputSchema: JsonInsertSchemaBase,
    outputSchema: JsonInsertOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, value, where } = JsonInsertSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        validateWhereClause(where);

        const safeCol = escapeIdentifier(column);
        const jsonValue = validateJsonString(value);
        const escapedPath = escape(path);
        const { existingPaths, totalRows, hasCheckRow } = await checkJsonPaths(
          adapter,
          table,
          column,
          where,
          escapedPath,
        );

        const unchanged = existingPaths === totalRows;
        if (hasCheckRow && (totalRows === 0 || unchanged)) {
          return buildPathMutationResponse(
            totalRows,
            totalRows,
            unchanged,
            "Path already exists in all matched rows; value was not modified (JSON_INSERT only inserts new paths)",
          );
        }

        const sql = `UPDATE ${escapeQualifiedTable(table)} SET \`${safeCol}\` = JSON_INSERT(COALESCE(\`${safeCol}\`, '{}'), ${escapedPath}, CAST(CONVERT(${escape(jsonValue)} USING utf8mb4) AS JSON)) WHERE ${where}`;

        const result = await adapter.executeWriteQuery(sql);
        return buildPathMutationResponse(
          totalRows,
          result.rowsAffected ?? 0,
          unchanged,
          "Path already exists in all matched rows; value was not modified (JSON_INSERT only inserts new paths)",
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_insert",
        });
      }
    },
  };
}

export function createJsonReplaceTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_replace",
    title: "MySQL JSON Replace",
    description: "Replace values in JSON columns only if the path exists.",
    group: "json",
    inputSchema: JsonReplaceSchemaBase,
    outputSchema: JsonReplaceOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, value, where } = JsonReplaceSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        validateWhereClause(where);

        const safeCol = escapeIdentifier(column);
        const jsonValue = validateJsonString(value);
        const escapedPath = escape(path);
        const { existingPaths, totalRows, hasCheckRow } = await checkJsonPaths(
          adapter,
          table,
          column,
          where,
          escapedPath,
        );

        const unchanged = existingPaths === 0;
        if (hasCheckRow && (totalRows === 0 || unchanged)) {
          return buildPathMutationResponse(
            totalRows,
            totalRows,
            unchanged,
            "Path does not exist in any matched rows; value was not modified (JSON_REPLACE only updates existing paths)",
          );
        }

        const sql = `UPDATE ${escapeQualifiedTable(table)} SET \`${safeCol}\` = JSON_REPLACE(\`${safeCol}\`, ${escapedPath}, CAST(CONVERT(${escape(jsonValue)} USING utf8mb4) AS JSON)) WHERE ${where}`;

        const result = await adapter.executeWriteQuery(sql);
        return buildPathMutationResponse(
          totalRows,
          result.rowsAffected ?? 0,
          unchanged,
          "Path does not exist in any matched rows; value was not modified (JSON_REPLACE only updates existing paths)",
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_replace",
        });
      }
    },
  };
}

export function createJsonRemoveTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_remove",
    title: "MySQL JSON Remove",
    description: "Remove values from JSON columns at specified paths.",
    group: "json",
    inputSchema: JsonRemoveSchemaBase,
    outputSchema: JsonRemoveOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, paths, where } = JsonRemoveSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        validateWhereClause(where);

        const pathArgs = paths.map((p) => escape(p)).join(", ");
        const { existingPaths, totalRows, hasCheckRow } = await checkJsonPaths(
          adapter,
          table,
          column,
          where,
          pathArgs,
        );

        const unchanged = existingPaths === 0;
        if (hasCheckRow && (totalRows === 0 || unchanged)) {
          return buildPathMutationResponse(
            totalRows,
            totalRows,
            unchanged,
            "None of the specified paths exist in any matched rows; values were not removed",
          );
        }

        const safeCol = escapeIdentifier(column);
        const sql = `UPDATE ${escapeQualifiedTable(table)} SET \`${safeCol}\` = JSON_REMOVE(\`${safeCol}\`, ${pathArgs}) WHERE ${where}`;

        const result = await adapter.executeWriteQuery(sql);
        return buildPathMutationResponse(
          totalRows,
          result.rowsAffected ?? 0,
          unchanged,
          "None of the specified paths exist in any matched rows; values were not removed",
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_remove",
        });
      }
    },
  };
}

export function createJsonArrayAppendTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_json_array_append",
    title: "MySQL JSON Array Append",
    description: "Append a value to a JSON array at the specified path.",
    group: "json",
    inputSchema: JsonArrayAppendSchemaBase,
    outputSchema: JsonArrayAppendOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, column, path, value, where } =
          JsonArrayAppendSchema.parse(params);

        validateQualifiedIdentifier(table, "table");
        validateIdentifier(column, "column");
        validateWhereClause(where);

        const safeCol = escapeIdentifier(column);
        const jsonValue = validateJsonString(value);
        const escapedPath = escape(path);
        const { existingPaths, totalRows, hasCheckRow } = await checkJsonPaths(
          adapter,
          table,
          column,
          where,
          escapedPath,
        );

        const unchanged = existingPaths === 0;
        if (hasCheckRow && (totalRows === 0 || unchanged)) {
          return buildPathMutationResponse(
            totalRows,
            totalRows,
            unchanged,
            "Path does not exist in any matched rows; value was not appended (JSON_ARRAY_APPEND requires the target path to exist)",
          );
        }

        const sql = `UPDATE ${escapeQualifiedTable(table)} SET \`${safeCol}\` = JSON_ARRAY_APPEND(\`${safeCol}\`, ${escapedPath}, CAST(CONVERT(${escape(jsonValue)} USING utf8mb4) AS JSON)) WHERE ${where}`;

        const result = await adapter.executeWriteQuery(sql);
        return buildPathMutationResponse(
          totalRows,
          result.rowsAffected ?? 0,
          unchanged,
          "Path does not exist in any matched rows; value was not appended (JSON_ARRAY_APPEND requires the target path to exist)",
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          module: "json",
          tool: "mysql_json_array_append",
        });
      }
    },
  };
}
