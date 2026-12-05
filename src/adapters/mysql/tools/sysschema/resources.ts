/**
 * MySQL sys Schema Tools - Resource Monitoring
 *
 * Tools for monitoring database resources and objects.
 * 3 tools: schema_stats, innodb_lock_waits, memory_summary.
 */

import { z } from "zod";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  SysSchemaStatsOutputSchema,
  SysInnoDBLockWaitsOutputSchema,
  SysMemorySummaryOutputSchema,
} from "../../schemas/sysschema.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
  MySQLMcpError,
  ValidationError,
  ErrorCategory,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

// =============================================================================
// Helpers
// =============================================================================

// =============================================================================
// Zod Schemas
// =============================================================================

const LimitSchemaBase = z.object({
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results to return"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const LimitSchema = z.preprocess(
  (val: unknown) => {
    if (!isRecord(val)) {
      return val;
    }
    const v = { ...val };
    const resolvedLimit = v["limit"] ?? v["max"] ?? v["count"];
    Reflect.deleteProperty(v, "max");
    Reflect.deleteProperty(v, "count");
    if (resolvedLimit !== undefined) {
      v["limit"] = resolvedLimit;
    } else {
      Reflect.deleteProperty(v, "limit");
    }
    return v;
  },
  z.object({
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

const SchemaStatsSchemaBase = z.object({
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  db: z.string().max(64).optional().describe("Alias for schema"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const SchemaStatsSchema = z.preprocess(
  (val: unknown) => {
    if (!isRecord(val)) {
      return val;
    }
    const v = { ...val };
    const resolvedSchema = v["schema"] ?? v["database"] ?? v["db"] ?? v["schemaName"];
    const resolvedLimit = v["limit"] ?? v["max"] ?? v["count"];
    for (const alias of ["database", "db", "schemaName", "max", "count"]) {
      Reflect.deleteProperty(v, alias);
    }
    if (resolvedSchema !== undefined && resolvedSchema !== "") {
      v["schema"] = resolvedSchema;
    } else {
      Reflect.deleteProperty(v, "schema");
    }
    if (resolvedLimit !== undefined) {
      v["limit"] = resolvedLimit;
    } else {
      Reflect.deleteProperty(v, "limit");
    }
    return v;
  },
  z.object({
    schema: z.string().max(64).optional(),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

export function cleanSysRow(row: Record<string, unknown>): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (
      value !== 0 &&
      value !== "0" &&
      value !== "0 ps" &&
      value !== "  0 ps" &&
      value !== "0 bytes" &&
      value !== "   0 bytes" &&
      value !== "" &&
      value !== null
    ) {
      cleaned[key] =
        (key === "waiting_query" || key === "blocking_query" || key === "query") &&
        typeof value === "string"
          ? sanitizeLogText(value)
          : value;
    }
  }
  return cleaned;
}

async function resolveSysSchemaName(
  adapter: MySQLAdapter,
  schema: string | undefined,
): Promise<{ schemaName?: string; error?: ReturnType<typeof formatHandlerErrorResponse> }> {
  if (schema) {
    const schemaCheck = await adapter.executeReadQuery(
      "WITH sys_query AS (SELECT schema_name FROM information_schema.schemata WHERE schema_name = ?) SELECT * FROM sys_query",
      [schema],
    );
    if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
      return {
        error: formatHandlerErrorResponse(
          new MySQLMcpError(
            `Schema '${schema}' does not exist`,
            "NOT_FOUND_ERROR",
            ErrorCategory.RESOURCE,
            { recoverable: false },
          ),
        ),
      };
    }
    return { schemaName: schema };
  }

  const dbResult = await adapter.executeReadQuery(
    "WITH sys_query AS (SELECT DATABASE() as db) SELECT * FROM sys_query",
  );
  const dbRow = (dbResult.rows ?? [])[0];
  if (typeof dbRow?.["db"] !== "string" || dbRow["db"] === "") {
    return {
      error: formatHandlerErrorResponse(
        new ValidationError(
          "No database selected and no schema provided. Please specify a schema.",
        ),
      ),
    };
  }
  return { schemaName: dbRow["db"] };
}

function buildSysSchemaQueries(actualLimit: number): {
  tableStatsQuery: string;
  indexStatsQuery: string;
  autoIncQuery: string;
} {
  return {
    tableStatsQuery: `
      WITH sys_query AS (
      SELECT
          t.table_schema, t.table_name, t.rows_fetched,
          sys.format_time(t.fetch_latency) AS fetch_latency,
          t.rows_inserted, sys.format_time(t.insert_latency) AS insert_latency,
          t.rows_updated, sys.format_time(t.update_latency) AS update_latency,
          t.rows_deleted, sys.format_time(t.delete_latency) AS delete_latency
      FROM sys.x$schema_table_statistics t
      WHERE t.table_schema = COALESCE(?, DATABASE())
      ORDER BY (t.fetch_latency + t.insert_latency + t.update_latency + t.delete_latency) DESC
      LIMIT ${String(actualLimit)}
      ) SELECT * FROM sys_query
    `,
    indexStatsQuery: `
      WITH sys_query AS (
      SELECT
          t.table_schema, t.table_name, t.index_name, t.rows_selected,
          sys.format_time(t.select_latency) AS select_latency,
          t.rows_inserted, sys.format_time(t.insert_latency) AS insert_latency,
          t.rows_updated, sys.format_time(t.update_latency) AS update_latency,
          t.rows_deleted, sys.format_time(t.delete_latency) AS delete_latency
      FROM sys.x$schema_index_statistics t
      WHERE t.table_schema = COALESCE(?, DATABASE())
      ORDER BY (t.select_latency + t.insert_latency + t.update_latency + t.delete_latency) DESC
      LIMIT ${String(actualLimit)}
      ) SELECT * FROM sys_query
    `,
    autoIncQuery: `
      WITH sys_query AS (
      SELECT
          table_schema, table_name, column_name, data_type, column_type, auto_increment_ratio
      FROM sys.schema_auto_increment_columns
      WHERE table_schema = COALESCE(?, DATABASE())
      ORDER BY auto_increment_ratio DESC
      LIMIT ${String(actualLimit)}
      ) SELECT * FROM sys_query
    `,
  };
}

async function handleSysSchemaStats(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { schema, limit } = SchemaStatsSchema.parse(params);
    const actualLimit = Math.min(limit, 100);
    const { tableStatsQuery, indexStatsQuery, autoIncQuery } =
      buildSysSchemaQueries(actualLimit);

    let resolved: Awaited<ReturnType<typeof resolveSysSchemaName>>;
    let tableStats: Awaited<ReturnType<typeof adapter.executeReadQuery>>;
    let indexStats: Awaited<ReturnType<typeof adapter.executeReadQuery>>;
    let autoIncStats: Awaited<ReturnType<typeof adapter.executeReadQuery>>;

    if (schema !== undefined && schema !== "") {
      resolved = await resolveSysSchemaName(adapter, schema);
      if (resolved.error !== undefined) {
        return resolved.error;
      }
      [tableStats, indexStats, autoIncStats] = await Promise.all([
        adapter.executeReadQuery(tableStatsQuery, [schema]),
        adapter.executeReadQuery(indexStatsQuery, [schema]),
        adapter.executeReadQuery(autoIncQuery, [schema]),
      ]);
    } else {
      [resolved, tableStats, indexStats, autoIncStats] = await Promise.all([
        resolveSysSchemaName(adapter, undefined),
        adapter.executeReadQuery(tableStatsQuery, [null]),
        adapter.executeReadQuery(indexStatsQuery, [null]),
        adapter.executeReadQuery(autoIncQuery, [null]),
      ]);
      if (resolved.error !== undefined) {
        return resolved.error;
      }
    }

    return withTokenEstimate({
      success: true,
      data: {
        tableStatistics: (tableStats.rows ?? []).map(cleanSysRow),
        indexStatistics: (indexStats.rows ?? []).map(cleanSysRow),
        autoIncrementStatus: autoIncStats.rows ?? [],
        tableStatisticsCount: (tableStats.rows ?? []).length,
        indexStatisticsCount: (indexStats.rows ?? []).length,
        autoIncrementStatusCount: (autoIncStats.rows ?? []).length,
        schemaName: resolved.schemaName,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

/**
 * Get schema object statistics
 */
export function createSysSchemaStatsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_schema_stats",
    title: "MySQL Schema Statistics",
    description:
      "Get aggregated statistics for a schema including tables, indexes, and auto-increment status.",
    group: "sysschema",
    inputSchema: SchemaStatsSchemaBase,
    outputSchema: SysSchemaStatsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSysSchemaStats(adapter, params),
  };
}

/**
 * Get InnoDB lock waits
 */
export function createSysInnoDBLockWaitsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_innodb_lock_waits",
    title: "MySQL InnoDB Lock Waits",
    description:
      "Get current InnoDB lock contention information from sys schema.",
    group: "sysschema",
    inputSchema: LimitSchemaBase,
    outputSchema: SysInnoDBLockWaitsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit } = LimitSchema.parse(params);
        const actualLimit = Math.min(limit, 100);

        const query = `
                WITH sys_query AS (
                SELECT
                    wait_started,
                    wait_age,
                    locked_table,
                    locked_index,
                    locked_type,
                    waiting_trx_id,
                    waiting_trx_started,
                    waiting_trx_age,
                    waiting_trx_rows_locked,
                    waiting_trx_rows_modified,
                    waiting_query,
                    waiting_lock_mode,
                    blocking_trx_id,
                    blocking_trx_started,
                    blocking_trx_age,
                    blocking_trx_rows_locked,
                    blocking_trx_rows_modified,
                    blocking_query,
                    blocking_lock_mode
                FROM sys.innodb_lock_waits
                ORDER BY wait_started
                LIMIT ${String(actualLimit)}
                ) SELECT * FROM sys_query
            `;

        const result = await adapter.executeReadQuery(query);

        return withTokenEstimate({
          success: true,
          data: {
            rows: (result.rows ?? []).map(cleanSysRow),
            count: result.rows?.length ?? 0,
            hasContention: (result.rows?.length ?? 0) > 0,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

/**
 * Get memory usage summary
 */
export function createSysMemorySummaryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_memory_summary",
    title: "MySQL Memory Summary",
    description: "Get memory usage summary by allocation type from sys schema.",
    group: "sysschema",
    inputSchema: LimitSchemaBase,
    outputSchema: SysMemorySummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit } = LimitSchema.parse(params);
        const actualLimit = Math.min(limit, 100);

        // Global memory summary
        const globalQuery = `
                WITH sys_query AS (
                SELECT
                    event_name,
                    current_count,
                    current_alloc,
                    current_avg_alloc,
                    high_count,
                    high_alloc,
                    high_avg_alloc
                FROM sys.memory_global_by_current_bytes
                LIMIT ${String(actualLimit)}
                ) SELECT * FROM sys_query
            `;

        // Memory by user
        const userQuery = `
                WITH sys_query AS (
                SELECT
                    user,
                    current_count_used,
                    current_allocated,
                    current_avg_alloc,
                    current_max_alloc,
                    total_allocated
                FROM sys.memory_by_user_by_current_bytes
                LIMIT ${String(actualLimit)}
                ) SELECT * FROM sys_query
            `;

        const [globalStats, userStats] = await Promise.all([
          adapter.executeReadQuery(globalQuery),
          adapter.executeReadQuery(userQuery),
        ]);

        return withTokenEstimate({
          success: true,
          data: {
            globalMemory: (globalStats.rows ?? []).map(cleanSysRow),
            memoryByUser: (userStats.rows ?? []).map(cleanSysRow),
            globalMemoryCount: (globalStats.rows ?? []).length,
            memoryByUserCount: (userStats.rows ?? []).length,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
