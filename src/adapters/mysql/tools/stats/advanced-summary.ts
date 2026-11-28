/**
 * MySQL Statistics Tools - Multi-Column Summary
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { SummaryOutputSchema } from "../../schemas/stats.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { validateWhereClause } from "../../../../utils/validators.js";
import {
  NUMERIC_TYPES,
  StatsSummarySchemaBase,
  StatsSummarySchema,
} from "./advanced-schemas.js";

// =============================================================================
// SUMMARY STATISTICS
// =============================================================================

export function createStatsSummaryTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_stats_summary",
    title: "Stats Summary",
    description:
      "Get summary statistics (count, avg, min, max, stddev) for multiple numeric columns. Defaults to all numeric columns if none specified.",
    group: "stats",
    inputSchema: StatsSummarySchemaBase,
    outputSchema: SummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsSummarySchema.parse(params);

        const { database, table, where } = parsed;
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
        
        if (parsed.columns !== undefined) {
          if (parsed.columns.length === 0) {
            return withTokenEstimate({
              success: true,
              data: {
                table,
                summaries: [],
              },
            });
          }
          // Verify they are valid columns
          for (const c of parsed.columns) {
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(c)) {
              return withTokenEstimate({
                success: false,
                code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: `Invalid column name in columns: ${c}`,
              });
            }
          }
        }
        
        const fullTableName = database ? `\`${database}\`.\`${table}\`` : (table.includes('.') ? table.split('.').map(p => `\`${p}\``).join('.') : `\`${table}\``);

        // Check if table exists (P154) and allow native error formatting
        await adapter.executeQuery(`SELECT 1 FROM ${fullTableName} LIMIT 1`);

        const dbParam = database ? database : (table.includes('.') ? table.split('.')[0] : null);
        const tblParam = database ? table : (table.includes('.') ? table.split('.')[1] : table);

        // Determine columns to summarize
        let targetColumns: string[];

        if (parsed.columns !== undefined) {
          targetColumns = parsed.columns;
        } else {
          // Auto-detect numeric columns
          const colQuery = `
            SELECT COLUMN_NAME, DATA_TYPE
            FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = ${dbParam != null ? '?' : 'DATABASE()'}
              AND TABLE_NAME = ?
            ORDER BY ORDINAL_POSITION
          `;
          const colResult = await adapter.executeQuery(colQuery, dbParam != null ? [dbParam, tblParam] : [tblParam]);
          const colRows = (colResult.rows ?? []).map((row) => ({
            COLUMN_NAME: String(row["COLUMN_NAME"]),
            DATA_TYPE: String(row["DATA_TYPE"]),
          }));

          targetColumns = colRows
            .filter((row) => NUMERIC_TYPES.has(row.DATA_TYPE.toLowerCase()))
            .map((row) => row.COLUMN_NAME);
        }

        if (targetColumns.length === 0) {
          return withTokenEstimate({
            success: true,
            data: {
              table,
              summaries: [],
            },
          });
        }

        // Build a single query for all columns
        const selectParts = targetColumns.flatMap((col) => [
          `COUNT(\`${col}\`) AS \`${col}_count\``,
          `AVG(\`${col}\`) AS \`${col}_avg\``,
          `MIN(\`${col}\`) AS \`${col}_min\``,
          `MAX(\`${col}\`) AS \`${col}_max\``,
          `STDDEV_SAMP(\`${col}\`) AS \`${col}_stddev\``,
        ]);

        const sql = `
          SELECT ${selectParts.join(",\n            ")}
          FROM ${fullTableName}
          ${whereClause}
        `;

        const result = await adapter.executeQuery(sql);
        const row = result.rows?.[0];

        const summaries = targetColumns.map((col) => {
          if (!row) {
            return { column: col, error: "No data returned" };
          }
          return {
            column: col,
            count: Number(row[`${col}_count`] ?? 0),
            avg: row[`${col}_avg`] !== null ? Number(row[`${col}_avg`]) : null,
            min: row[`${col}_min`] !== null ? Number(row[`${col}_min`]) : null,
            max: row[`${col}_max`] !== null ? Number(row[`${col}_max`]) : null,
            stddev:
              row[`${col}_stddev`] !== null
                ? Number(row[`${col}_stddev`])
                : null,
          };
        });

        return withTokenEstimate({
          success: true,
          data: {
            table,
            summaries,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
