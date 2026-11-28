/**
 * MySQL Statistics Tools - Ranking & Distribution (Top-N, Distinct, Frequency)
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  TopNOutputSchema,
  DistinctOutputSchema,
  FrequencyOutputSchema,
} from "../../schemas/stats.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { validateWhereClause } from "../../../../utils/validators.js";
import {
  LONG_CONTENT_TYPES,
  StatsTopNSchemaBase,
  StatsTopNSchema,
  StatsDistinctSchemaBase,
  StatsDistinctSchema,
  StatsFrequencySchemaBase,
  StatsFrequencySchema,
} from "./advanced-schemas.js";

// =============================================================================
// TOP N
// =============================================================================

export function createStatsTopNTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_top_n",
    title: "Stats Top N",
    description:
      "Get the top N rows ranked by a column. Auto-excludes long-content columns (text, json, blob) from output unless selectColumns is specified.",
    group: "stats",
    inputSchema: StatsTopNSchemaBase,
    outputSchema: TopNOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsTopNSchema.parse(params);

        const { database, table, column, n, direction, selectColumns, where } = parsed;
        validateWhereClause(where);
        const whereClause = where ? `WHERE (${where})` : "";

        if (database && !/^[a-zA-Z0-9_]+$/.test(database)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid database name",
          });
        }
        if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(table)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
          });
        }
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name",
          });
        }
        if (selectColumns && selectColumns.length > 0) {
          for (const c of selectColumns) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c)) {
              return withTokenEstimate({
                success: false,
                code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: `Invalid column name in selectColumns: ${c}`,
              });
            }
          }
        }
        
        const fullTableName = database ? `\`${database}\`.\`${table}\`` : (table.includes('.') ? table.split('.').map(p => `\`${p}\``).join('.') : `\`${table}\``);

        let columnList: string;
        let hint: string | undefined;

        if (selectColumns && selectColumns.length > 0) {
          // User-specified columns
          columnList = selectColumns.map((c) => `\`${c}\``).join(", ");
        } else {
          // Auto-exclude long content columns
          const colQuery = `
            SELECT COLUMN_NAME, DATA_TYPE
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ${database ? '?' : (table.includes('.') ? '?' : 'DATABASE()')} AND TABLE_NAME = ?
            ORDER BY ORDINAL_POSITION
          `;
          const dbParam = database ? database : (table.includes('.') ? table.split('.')[0] : null);
          const tblParam = database ? table : (table.includes('.') ? table.split('.')[1] : table);
          const colResult = await adapter.executeQuery(colQuery, dbParam ? [dbParam, tblParam] : [tblParam]);
          const allCols = (colResult.rows ?? []).map((row) => ({
            COLUMN_NAME: String(row["COLUMN_NAME"]),
            DATA_TYPE: String(row["DATA_TYPE"]),
          }));

          const excluded: string[] = [];
          const included: string[] = [];

          for (const col of allCols) {
            if (LONG_CONTENT_TYPES.has(col.DATA_TYPE.toLowerCase())) {
              excluded.push(col.COLUMN_NAME);
            } else {
              included.push(col.COLUMN_NAME);
            }
          }

          if (excluded.length > 0 && included.length > 0) {
            hint = `Auto-excluded long-content columns: ${excluded.join(", ")}. Use selectColumns to override.`;
          } else if (excluded.length > 0 && included.length === 0) {
            hint = `All columns are long-content. Could not auto-exclude.`;
          }

          columnList =
            included.length > 0
              ? included.map((c) => `\`${c}\``).join(", ")
              : "*";
        }

        const sql = `
          SELECT ${columnList}
          FROM ${fullTableName}
          ${whereClause}
          ORDER BY \`${column}\` ${direction.toUpperCase()}
          LIMIT ${String(n)}
        `;

        const result = await adapter.executeQuery(sql);
        const rows = result.rows ?? [];

        const data: Record<string, unknown> = {
          column,
          direction,
          count: rows.length,
        };

        if (rows.length > 0) {
          data["rows"] = rows;
        }

        if (hint) {
          data["hint"] = hint;
        }

        return withTokenEstimate({ success: true, data });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

// =============================================================================
// DISTINCT VALUES
// =============================================================================

export function createStatsDistinctTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_distinct",
    title: "Stats Distinct",
    description:
      "Get distinct values from a column with count. Useful for understanding cardinality and unique value distribution.",
    group: "stats",
    inputSchema: StatsDistinctSchemaBase,
    outputSchema: DistinctOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsDistinctSchema.parse(params);

        const { database, table, column, limit, where } = parsed;
        validateWhereClause(where);
        const whereClause = where ? `WHERE (${where})` : "";

        if (database && !/^[a-zA-Z0-9_]+$/.test(database)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid database name",
          });
        }
        if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(table)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
          });
        }
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name",
          });
        }

        const fullTableName = database ? `\`${database}\`.\`${table}\`` : (table.includes('.') ? table.split('.').map(p => `\`${p}\``).join('.') : `\`${table}\``);

        const sql = `
          SELECT DISTINCT \`${column}\` AS value
          FROM ${fullTableName}
          ${whereClause}
          ORDER BY \`${column}\`
          LIMIT ${String(limit)}
        `;

        const result = await adapter.executeQuery(sql);
        const values = (result.rows ?? []).map((row) => row["value"]);

        // Get total distinct count including NULLs
        const countSql = `
          SELECT COUNT(*) AS cnt FROM (
            SELECT DISTINCT \`${column}\`
            FROM ${fullTableName}
            ${whereClause}
          ) t
        `;
        const countResult = await adapter.executeQuery(countSql);
        const distinctCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);

        return withTokenEstimate({
          success: true,
          data: {
            column,
            count: distinctCount,
            values,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

// =============================================================================
// FREQUENCY DISTRIBUTION
// =============================================================================

export function createStatsFrequencyTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_stats_frequency",
    title: "Stats Frequency",
    description:
      "Get value frequency distribution (count per unique value) ordered by frequency descending. Shows the most common values first.",
    group: "stats",
    inputSchema: StatsFrequencySchemaBase,
    outputSchema: FrequencyOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsFrequencySchema.parse(params);

        const { database, table, column, limit, where } = parsed;
        validateWhereClause(where);
        const whereClause = where ? `WHERE (${where})` : "";

        if (database && !/^[a-zA-Z0-9_]+$/.test(database)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid database name",
          });
        }
        if (!/^[a-zA-Z0-9_]+(\.[a-zA-Z0-9_]+)?$/.test(table)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
          });
        }
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(column)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name",
          });
        }

        const fullTableName = database ? `\`${database}\`.\`${table}\`` : (table.includes('.') ? table.split('.').map(p => `\`${p}\``).join('.') : `\`${table}\``);

        const sql = `
          SELECT
            \`${column}\` AS value,
            COUNT(*) AS frequency,
            ROUND(COUNT(*) * 100.0 / SUM(COUNT(*)) OVER(), 2) AS percentage
          FROM ${fullTableName}
          ${whereClause}
          GROUP BY \`${column}\`
          ORDER BY COUNT(*) DESC
          LIMIT ${String(limit)}
        `;

        const result = await adapter.executeQuery(sql);
        const distribution = (result.rows ?? []).map((row) => ({
          value: row["value"],
          frequency: Number(row["frequency"]),
          percentage: Number(row["percentage"]),
        }));

        // Get total distinct count
        const countSql = `
          SELECT COUNT(DISTINCT \`${column}\`) AS cnt
          FROM ${fullTableName}
          ${whereClause}
        `;
        const countResult = await adapter.executeQuery(countSql);
        const distinctValues = Number(countResult.rows?.[0]?.["cnt"] ?? 0);

        return withTokenEstimate({
          success: true,
          data: {
            column,
            distinctValues,
            distribution,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
