/**
 * MySQL sys Schema Tools - Activity Monitoring
 *
 * Tools for monitoring user and host activity.
 * 2 tools: user_summary, host_summary.
 */

import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  SysUserSummaryOutputSchema,
  SysHostSummaryOutputSchema,
} from "../../schemas/sysschema.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { cleanSysRow } from "./resources.js";

// =============================================================================
// Helpers
// =============================================================================

// =============================================================================
// Zod Schemas
// =============================================================================

const UserSummarySchemaBase = z.object({
  user: z.string().max(64).optional().describe("Filter by specific user. Anti-Hallucination: Pass 'user', not 'userName' or 'account'."),
  username: z.string().max(64).optional().describe("Alias for user"),
  userName: z.string().max(64).optional().describe("Alias for user"),
  user_name: z.string().max(64).optional().describe("Alias for user"),
  account: z.string().max(64).optional().describe("Alias for user"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const UserSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") {
      return val;
    }
    const v = { ...toRecord(val) };
    const resolvedUser = v["user"] ?? v["username"] ?? v["userName"] ?? v["user_name"] ?? v["account"];
    const resolvedLimit = v["limit"] ?? v["max"] ?? v["count"];
    for (const alias of ["username", "userName", "user_name", "account", "max", "count"]) {
      Reflect.deleteProperty(v, alias);
    }
    if (resolvedUser !== undefined && resolvedUser !== "") {
      v["user"] = resolvedUser;
    } else {
      Reflect.deleteProperty(v, "user");
    }
    if (resolvedLimit !== undefined) {
      v["limit"] = resolvedLimit;
    } else {
      Reflect.deleteProperty(v, "limit");
    }
    return v;
  },
  z.object({
    user: z.string().max(64).optional(),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

const HostSummarySchemaBase = z.object({
  host: z.string().max(255).optional().describe("Filter by specific host. Anti-Hallucination: Pass 'host', not 'hostName' or 'ip'."),
  hostname: z.string().max(255).optional().describe("Alias for host"),
  hostName: z.string().max(255).optional().describe("Alias for host"),
  host_name: z.string().max(255).optional().describe("Alias for host"),
  ip: z.string().max(255).optional().describe("Alias for host"),
  address: z.string().max(255).optional().describe("Alias for host"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of results"),
  max: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  count: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
}).strict();

const HostSummarySchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") {
      return val;
    }
    const v = { ...toRecord(val) };
    const resolvedHost = v["host"] ?? v["hostname"] ?? v["hostName"] ?? v["host_name"] ?? v["ip"] ?? v["address"];
    const resolvedLimit = v["limit"] ?? v["max"] ?? v["count"];
    for (const alias of ["hostname", "hostName", "host_name", "ip", "address", "max", "count"]) {
      Reflect.deleteProperty(v, alias);
    }
    if (resolvedHost !== undefined && resolvedHost !== "") {
      v["host"] = resolvedHost;
    } else {
      Reflect.deleteProperty(v, "host");
    }
    if (resolvedLimit !== undefined) {
      v["limit"] = resolvedLimit;
    } else {
      Reflect.deleteProperty(v, "limit");
    }
    return v;
  },
  z.object({
    host: z.string().max(255).optional(),
    limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(1000)).default(5),
  }).strict()
);

/**
 * Get user activity summary
 */
export function createSysUserSummaryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_user_summary",
    title: "MySQL User Summary",
    description:
      "Get user activity summary including statements, connections, and latency from sys schema.",
    group: "sysschema",
    inputSchema: UserSummarySchemaBase,
    outputSchema: SysUserSummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { user, limit } = UserSummarySchema.parse(params);

        const actualLimit = Math.min(limit, 100);

        let query = `
                WITH sys_query AS (
                SELECT
                    user,
                    statements,
                    statement_latency,
                    statement_avg_latency,
                    table_scans,
                    file_ios,
                    file_io_latency,
                    current_connections,
                    total_connections
                FROM sys.user_summary
                ) SELECT * FROM sys_query
            `;

        const queryParams: unknown[] = [];
        if (user !== undefined) {
          query += " WHERE user = ?";
          queryParams.push(user);
        }

        query += ` LIMIT ${String(actualLimit)}`;

        const result = await adapter.executeReadQuery(query, queryParams);

        if (user !== undefined && (!result.rows || result.rows.length === 0)) {
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              `User '${user}' not found`,
              "NOT_FOUND_ERROR",
              ErrorCategory.RESOURCE,
              { recoverable: false },
            ),
          );
        }

        return withTokenEstimate({
          success: true,
          data: {
            rows: (result.rows ?? []).map(cleanSysRow),
            count: result.rows?.length ?? 0,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

async function handleSysHostSummary(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { host, limit } = HostSummarySchema.parse(params);
    const actualLimit = Math.min(limit, 100);

    let query = `
      WITH sys_query AS (
      SELECT
          host,
          statements,
          statement_latency,
          statement_avg_latency,
          table_scans,
          file_ios,
          file_io_latency,
          current_connections,
          total_connections
      FROM sys.host_summary
      ) SELECT * FROM sys_query
    `;

    const queryParams: unknown[] = [];
    if (host !== undefined) {
      query += " WHERE host = ?";
      queryParams.push(host);
    }
    query += ` LIMIT ${String(actualLimit)}`;

    const result = await adapter.executeReadQuery(query, queryParams);
    if (host !== undefined && (!result.rows || result.rows.length === 0)) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Host '${host}' not found`,
          "NOT_FOUND_ERROR",
          ErrorCategory.RESOURCE,
          { recoverable: false },
        ),
      );
    }

    return withTokenEstimate({
      success: true,
      data: {
        rows: (result.rows ?? []).map(cleanSysRow),
        count: result.rows?.length ?? 0,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

/**
 * Get host connection summary
 */
export function createSysHostSummaryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_sys_host_summary",
    title: "MySQL Host Summary",
    description: "Get connection and activity summary by host from sys schema.",
    group: "sysschema",
    inputSchema: HostSummarySchemaBase,
    outputSchema: SysHostSummaryOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleSysHostSummary(adapter, params),
  };
}
