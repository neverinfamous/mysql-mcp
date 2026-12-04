/**
 * MySQL Statistics Tools - Ranking & Distribution (Top-N, Distinct, Frequency)
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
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
import { validateWhereClause, parseQualifiedTable } from "../../../../utils/validators.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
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

type RankingTableResult =
  | { ok: true; dbPart: string | undefined; tblPart: string; fullTableName: string }
  | { ok: false; errorResponse: unknown };

function resolveRankingTable(
  table: string,
  database: string | undefined,
  column: string,
): RankingTableResult {
  if (database && !/^[a-zA-Z0-9_]{1,64}$/.test(database)) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid database name",
      }),
    };
  }
  if (!/^[a-zA-Z0-9_]{1,64}(\.[a-zA-Z0-9_]{1,64})?$/.test(table)) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid table name",
      }),
    };
  }
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(column)) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: "Invalid column name",
      }),
    };
  }
  const parsedTable = parseQualifiedTable(table);
  if (database !== undefined && database !== "" && parsedTable.schema !== undefined && parsedTable.schema !== database) {
    return {
      ok: false,
      errorResponse: withTokenEstimate({
        success: false,
        code: "VALIDATION_ERROR", category: "validation", recoverable: false,
        error: `Schema mismatch: database '${database}' does not match table schema '${parsedTable.schema}'`,
      }),
    };
  }
  const dbPart = database !== undefined && database !== "" ? database : parsedTable.schema;
  const tblPart = parsedTable.table;
  const fullTableName = dbPart !== undefined && dbPart !== "" ? `\`${dbPart}\`.\`${tblPart}\`` : `\`${tblPart}\``;
  return { ok: true, dbPart, tblPart, fullTableName };
}

async function resolveTopNColumnList(
  adapter: MySQLAdapter,
  database: string | undefined,
  table: string,
  selectColumns: string[] | undefined,
): Promise<{ columnList: string; hint: string | undefined }> {
  if (selectColumns && selectColumns.length > 0) {
    return {
      columnList: selectColumns.map((c) => `\`${c}\``).join(", "),
      hint: undefined,
    };
  }
  const colQuery = `
    SELECT COLUMN_NAME, DATA_TYPE
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = ${database ? "?" : table.includes(".") ? "?" : "DATABASE()"} AND TABLE_NAME = ?
    ORDER BY ORDINAL_POSITION
  `;
  const dbParam = database ? database : table.includes(".") ? table.split(".")[0] : null;
  const tblParam = database ? table : table.includes(".") ? table.split(".")[1] : table;
  const colResult = await adapter.executeReadQuery(
    colQuery,
    dbParam ? [dbParam, tblParam] : [tblParam],
  );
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

  let hint: string | undefined;
  if (excluded.length > 0 && included.length > 0) {
    hint = `Auto-excluded long-content columns: ${excluded.join(", ")}. Use selectColumns to override.`;
  } else if (excluded.length > 0 && included.length === 0) {
    hint = `All columns are long-content. Could not auto-exclude.`;
  }

  const columnList =
    included.length > 0 ? included.map((c) => `\`${c}\``).join(", ") : "*";
  return { columnList, hint };
}

async function handleStatsTopN(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsTopNSchema.parse(params);
    const { database, table, column, n, direction, selectColumns, where } = parsed;
    validateWhereClause(where);
    const whereClause = where ? `WHERE (${where})` : "";

    const resolved = resolveRankingTable(table, database, column);
    if (!resolved.ok) {
      return resolved.errorResponse;
    }
    const { dbPart, tblPart, fullTableName } = resolved;

    if (selectColumns && selectColumns.length > 0) {
      for (const c of selectColumns) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(c)) {
          return withTokenEstimate({
            success: false,
            code: "VALIDATION_ERROR", category: "validation", recoverable: false, error: `Invalid column name in selectColumns: ${c}`,
          });
        }
      }
    }

    const { columnList, hint } = await resolveTopNColumnList(
      adapter,
      dbPart,
      tblPart,
      selectColumns,
    );

    const sql = `
      SELECT ${columnList}
      FROM ${fullTableName}
      ${whereClause}
      ORDER BY \`${column}\` ${direction.toUpperCase()}
      LIMIT ${String(n)}
    `;

    const result = await adapter.executeReadQuery(sql);
    const rows = result.rows ?? [];
    return withTokenEstimate({
      success: true,
      data: {
        column,
        direction,
        count: rows.length,
        ...(rows.length > 0 ? { rows } : {}),
        ...(hint ? { hint } : {}),
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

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
    handler: (params: unknown, _context: RequestContext) =>
      handleStatsTopN(adapter, params),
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

        const resolved = resolveRankingTable(table, database, column);
        if (!resolved.ok) {
          return resolved.errorResponse;
        }
        const { fullTableName } = resolved;

        const sql = `
          SELECT DISTINCT \`${column}\` AS value
          FROM ${fullTableName}
          ${whereClause}
          ORDER BY \`${column}\`
          LIMIT ${String(limit)}
        `;

        const result = await adapter.executeReadQuery(sql);
        const values = (result.rows ?? []).map((row) => row["value"]);

        // Get total distinct count including NULLs
        const countSql = `
          SELECT COUNT(*) AS cnt FROM (
            SELECT DISTINCT \`${column}\`
            FROM ${fullTableName}
            ${whereClause}
          ) t
        `;
        const countResult = await adapter.executeReadQuery(countSql);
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

        const resolved = resolveRankingTable(table, database, column);
        if (!resolved.ok) {
          return resolved.errorResponse;
        }
        const { fullTableName } = resolved;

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

        const result = await adapter.executeReadQuery(sql);
        const distribution = (result.rows ?? []).map((row) => ({
          value: row["value"],
          frequency: toFiniteNumber(row["frequency"]) ?? 0,
          percentage: toFiniteNumber(row["percentage"]) ?? 0,
        }));

        // Get total distinct count
        const countSql = `
          SELECT COUNT(DISTINCT \`${column}\`) AS cnt
          FROM ${fullTableName}
          ${whereClause}
        `;
        const countResult = await adapter.executeReadQuery(countSql);
        const distinctValues = toFiniteNumber(countResult.rows?.[0]?.["cnt"]) ?? 0;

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
