import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import {
  ProxySQLUsersInputSchema,
  ProxySQLUsersInputSchemaBase,
  ProxySQLVariableFilterSchema,
  ProxySQLVariableFilterSchemaBase,
  ProxySQLLimitInputSchema,
  ProxySQLLimitInputSchemaBase,
  ProxySQLUsersOutputSchema,
  ProxySQLGlobalVariablesOutputSchema,
  ProxySQLProcessListOutputSchema,
} from "../../schemas/proxysql.js";
import { proxySQLQuery, redactSensitiveVariables } from "./utils.js";
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../../../../utils/sql-secret-redactor.js";
import { isRecord } from "../../../../utils/type-guards.js";

export function createProxySQLUsersTool(): ToolDefinition {
  return {
    name: "proxysql_users",
    title: "ProxySQL Users",
    description:
      "List configured MySQL users from mysql_users table. Shows username, active status, default hostgroup, and connection limits. Passwords are redacted.",
    group: "proxysql",
    inputSchema: ProxySQLUsersInputSchemaBase,
    outputSchema: ProxySQLUsersOutputSchema,
    requiredScopes: ["read"],
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { username } = ProxySQLUsersInputSchema.parse(params);
        let sql = "SELECT username, active, use_ssl, default_hostgroup, default_schema, transaction_persistent, max_connections, comment FROM mysql_users";
        const queryParams: unknown[] = [];
        if (username !== undefined) {
          sql += " WHERE username = ?";
          queryParams.push(username);
        }
        const rows = await proxySQLQuery(sql, undefined, queryParams);
        return withTokenEstimate({
          success: true,
          data: {
            users: sanitizeLogValue(rows),
            count: rows.length,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

async function fetchProxySQLGlobalVariables(
  params: unknown,
): Promise<unknown> {
  try {
    const { prefix, like, limit } = ProxySQLVariableFilterSchema.parse(params);
    const conditions: string[] = [];
    const queryParams: unknown[] = [];

    if (prefix === "mysql") {
      conditions.push("variable_name LIKE 'mysql-%'");
    } else if (prefix === "admin") {
      conditions.push("variable_name LIKE 'admin-%'");
    }

    if (like) {
      conditions.push("variable_name LIKE ?");
      queryParams.push(like);
    }

    const whereClause =
      conditions.length > 0 ? " WHERE " + conditions.join(" AND ") : "";

    const maxRows = Math.max(0, Math.floor(limit ?? 10));
    const rows = await proxySQLQuery(
      `SELECT *, COUNT(*) OVER() AS _total_count FROM global_variables${whereClause} LIMIT ?`,
      undefined,
      [...queryParams, maxRows],
    );

    let totalVarsAvailable: number;
    if (rows.length > 0) {
      const rawTotal = rows[0]?.["_total_count"];
      totalVarsAvailable =
        typeof rawTotal === "number" || typeof rawTotal === "string"
          ? Number(rawTotal)
          : rows.length;
    } else if (maxRows === 0) {
      const countRows = await proxySQLQuery(
        `SELECT COUNT(*) AS cnt FROM global_variables${whereClause}`,
        undefined,
        queryParams,
      );
      const countRow = countRows[0] ?? { cnt: 0 };
      totalVarsAvailable = Number(countRow["cnt"]);
    } else {
      totalVarsAvailable = 0;
    }

    const cleanRows = rows.map((row) => {
      if (!("_total_count" in row)) return row;
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(row)) {
        if (key !== "_total_count") {
          out[key] = val;
        }
      }
      return out;
    });

    const redactedRows = redactSensitiveVariables(cleanRows);

    return withTokenEstimate({
      success: true,
      data: {
        variables: redactedRows,
        count: redactedRows.length,
        totalVarsAvailable,
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

export function createProxySQLGlobalVariablesTool(): ToolDefinition {
  return {
    name: "proxysql_global_variables",
    title: "ProxySQL Global Variables",
    description:
      "Get ProxySQL global variables. Filter by prefix: mysql (MySQL proxy settings), admin (admin interface settings), or all. Use like parameter for pattern matching.",
    group: "proxysql",
    inputSchema: ProxySQLVariableFilterSchemaBase,
    outputSchema: ProxySQLGlobalVariablesOutputSchema,
    requiredScopes: ["read"],
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: (params: unknown, _context: RequestContext) =>
      fetchProxySQLGlobalVariables(params),
  };
}

export function createProxySQLProcessListTool(): ToolDefinition {
  return {
    name: "proxysql_process_list",
    title: "ProxySQL Process List",
    description:
      "Get active client sessions similar to MySQL SHOW PROCESSLIST. Shows session ID, user, database, client/server hosts, and current command.",
    group: "proxysql",
    inputSchema: ProxySQLLimitInputSchemaBase,
    outputSchema: ProxySQLProcessListOutputSchema,
    requiredScopes: ["read"],
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit } = ProxySQLLimitInputSchema.parse(params);
        const maxRows = Math.max(0, Math.floor(limit ?? 20));
        const rows = await proxySQLQuery(
          `SELECT * FROM stats_mysql_processlist LIMIT ?`,
          undefined,
          [maxRows],
        );
        const sanitizedRows = rows.map((r) => {
          const withRedactedInfo =
            typeof r["info"] === "string"
              ? { ...r, info: redactSqlCredentials(r["info"]) }
              : r;
          const sanitized = sanitizeLogValue(withRedactedInfo);
          return isRecord(sanitized) ? sanitized : withRedactedInfo;
        });
        return withTokenEstimate({
          success: true,
          data: {
            processes: sanitizedRows,
            count: sanitizedRows.length,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
