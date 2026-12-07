/**
 * MySQL Security - User Privileges Tool
 *
 * Extracted from data-protection.ts for modularity.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { SecurityUserPrivilegesOutputSchema } from "../../schemas/security.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/modules/errors.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { escapeIdentifier, coerceStrictBoolean } from "../../../../utils/validators.js";
import { format } from "mysql2";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../../../../utils/sql-secret-redactor.js";

const UserPrivilegesSchemaBase = z.object({
  user: z
    .unknown()
    .optional()
    .describe("Filter by username. Required to prevent payload bloat."),
  userName: z.unknown().optional().describe("Alias for user"),
  username: z.unknown().optional().describe("Alias for user"),
  name: z.unknown().optional().describe("Alias for user"),
  host: z.unknown().optional().describe("Host pattern"),
  includeRoles: z.unknown().optional().describe("Include role grants"),
  summary: z
    .unknown()
    .optional()
    .describe("Return condensed summary (privilege counts) instead of raw GRANT strings"),
  format: z
    .unknown()
    .optional()
    .describe("Alias for summary: 'summary' or 'full'"),
}).strict();

const UserPrivilegesSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val !== "object" || val === null) return val;
    const obj = { ...(isRecord(val) ? val : {}) };
    let user = obj["user"];
    if (user === undefined || user === null || user === "") {
      user = obj["userName"] ?? obj["username"] ?? obj["name"];
    }
    if (Array.isArray(user) && user.length > 0) {
      user = String(user[0]);
    } else if (typeof user === "string" && user.includes("@")) {
      const parts = user.split("@");
      user = parts[0];
      if (obj["host"] === undefined) {
        obj["host"] = parts.slice(1).join("@");
      }
    }

    let summary = obj["summary"];
    if (summary === undefined && "format" in obj) {
      summary = obj["format"] === "summary";
    }
    const includeRoles = coerceStrictBoolean(obj["includeRoles"]);
    summary = coerceStrictBoolean(summary);
    for (const alias of ["userName", "username", "name", "format"]) {
      Reflect.deleteProperty(obj, alias);
    }
    if (user !== undefined) obj["user"] = user;
    else Reflect.deleteProperty(obj, "user");
    if (summary !== undefined) obj["summary"] = summary;
    else Reflect.deleteProperty(obj, "summary");
    if (includeRoles !== undefined) obj["includeRoles"] = includeRoles;
    else Reflect.deleteProperty(obj, "includeRoles");
    return obj;
  },
  z.object({
    user: z.string().max(128).default(""),
    host: z.string().max(255).default("%"),
    includeRoles: z.boolean().default(true),
    summary: z.boolean().default(false),
  }).strict(),
);

async function fetchRoleMap(
  adapter: MySQLAdapter,
  chunk: Record<string, unknown>[],
): Promise<Map<string, string[]>> {
  const roleMap = new Map<string, string[]>();
  if (chunk.length === 0) return roleMap;

  try {
    const conditions: string[] = [];
    const params: string[] = [];
    for (const u of chunk) {
      conditions.push("(TO_USER = ? AND TO_HOST = ?)");
      params.push(String(u["User"]), String(u["Host"]));
    }
    // [AGENT-HINT]: rawQuery + /* mcp-force-write */ pins mysql.* system-table reads to the primary under ProxySQL read/write split.
    const rolesResult = await adapter.rawQuery(
      format(
        `/* mcp-force-write */ SELECT TO_USER, TO_HOST, FROM_USER, FROM_HOST
         FROM mysql.role_edges
         WHERE ${conditions.join(" OR ")}`,
        params,
      ),
    );
    for (const r of rolesResult.rows ?? []) {
      const key = `${String(r["TO_USER"])}@${String(r["TO_HOST"])}`;
      const list = roleMap.get(key) ?? [];
      list.push(`${String(r["FROM_USER"])}@${String(r["FROM_HOST"])}`);
      roleMap.set(key, list);
    }
  } catch (err: unknown) {
    const errRecord = isRecord(err) ? err : undefined;
    const errno = errRecord?.["errno"];
    const code = errRecord?.["code"];
    const message = err instanceof Error ? err.message : String(err);
    const isMissingRoleEdges =
      errno === 1146 ||
      code === "ER_NO_SUCH_TABLE" ||
      message.toLowerCase().includes("doesn't exist");
    if (isMissingRoleEdges) {
      logger.warn("mysql.role_edges unavailable; skipping role lookup", {
        module: "TOOLS",
        error: message,
      });
      return roleMap;
    }
    logger.warn("Failed to query mysql.role_edges", {
      module: "TOOLS",
      error: message,
    });
    throw err;
  }
  return roleMap;
}

function summarizeGrants(
  grants: string[],
  roles: string[],
  userName: string,
  userHost: string,
  userRow: Record<string, unknown>,
): Record<string, unknown> {
  const globalPrivileges: string[] = [];
  let hasAllPrivileges = false;
  let hasWithGrantOption = false;

  for (const grant of grants) {
    if (grant.includes("ALL PRIVILEGES")) hasAllPrivileges = true;
    if (grant.includes("WITH GRANT OPTION")) hasWithGrantOption = true;
    const globalMatch = /GRANT\s+(.+?)\s+ON\s+\*\.\*\s+TO/i.exec(grant);
    if (globalMatch?.[1]) {
      globalPrivileges.push(
        ...globalMatch[1].split(",").map((p) => p.trim()),
      );
    }
  }
  const deduped = [...new Set(globalPrivileges)];
  return {
    user: userName,
    host: userHost,
    authPlugin: userRow["authPlugin"],
    accountLocked: userRow["accountLocked"] === "Y",
    passwordExpired: userRow["passwordExpired"] === "Y",
    grantCount: grants.length,
    roleCount: roles.length,
    hasAllPrivileges,
    hasWithGrantOption,
    globalPrivileges: deduped.slice(0, 10),
    totalGlobalPrivileges: deduped.length,
  };
}

async function buildUserPrivilegeRecord(
  adapter: MySQLAdapter,
  userRow: Record<string, unknown>,
  includeRoles: boolean,
  summary: boolean,
  roleMap: Map<string, string[]>,
): Promise<Record<string, unknown>> {
  const userName = sanitizeLogText(String(userRow["User"]));
  const userHost = sanitizeLogText(String(userRow["Host"]));
  const grantsResult = await adapter.rawQuery(
    `SHOW GRANTS FOR \`${escapeIdentifier(String(userRow["User"]))}\`@\`${escapeIdentifier(String(userRow["Host"]))}\``,
  );
  const grants = (grantsResult.rows ?? []).map((r) =>
    sanitizeLogText(redactSqlCredentials(String(Object.values(r)[0]))),
  );
  const roles = (includeRoles ? (roleMap.get(`${String(userRow["User"])}@${String(userRow["Host"])}`) ?? []) : []).map(
    (role) => sanitizeLogText(role),
  );

  if (summary) {
    return summarizeGrants(grants, roles, userName, userHost, userRow);
  }
  return {
    user: userName,
    host: userHost,
    authPlugin: sanitizeLogValue(userRow["authPlugin"]),
    accountLocked: userRow["accountLocked"] === "Y",
    passwordExpired: userRow["passwordExpired"] === "Y",
    grants,
    roles,
  };
}

async function collectUserPrivilegeRecords(
  adapter: MySQLAdapter,
  user: string,
  host: string,
  includeRoles: boolean,
  summary: boolean,
): Promise<Record<string, unknown>[]> {
  const conditions = ["User = ?"];
  const queryParams = [user];
  if (host !== "%") {
    conditions.push("Host = ?");
    queryParams.push(host);
  }
  const usersResult = await adapter.rawQuery(
    format(
      `/* mcp-force-write */ SELECT User, Host, plugin AS authPlugin, account_locked AS accountLocked, password_expired AS passwordExpired, password_lifetime AS passwordLifetime, max_connections AS maxConnections, max_user_connections AS maxUserConnections FROM mysql.user WHERE ${conditions.join(" AND ")}`,
      queryParams,
    ),
  );

  const userRows = usersResult.rows ?? [];
  const BATCH_SIZE = 10;
  const chunks: Record<string, unknown>[][] = [];
  for (let i = 0; i < userRows.length; i += BATCH_SIZE) {
    chunks.push(userRows.slice(i, i + BATCH_SIZE));
  }
  const allRecords: Record<string, unknown>[] = [];
  await chunks.reduce<Promise<void>>(async (chain, chunk) => {
    await chain;
    const roleMap = includeRoles
      ? await fetchRoleMap(adapter, chunk)
      : new Map<string, string[]>();
    const chunkRecords = await Promise.all(
      chunk.map((u) => buildUserPrivilegeRecord(adapter, u, includeRoles, summary, roleMap)),
    );
    allRecords.push(...chunkRecords);
  }, Promise.resolve());
  return allRecords;
}

/**
 * Retrieve comprehensive privilege and role grant reports for a MySQL user.
 */
export function createSecurityUserPrivilegesTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_user_privileges",
    title: "MySQL User Privileges",
    description: "Get comprehensive privilege report for users.",
    group: "security",
    inputSchema: UserPrivilegesSchemaBase,
    outputSchema: SecurityUserPrivilegesOutputSchema,
    requiredScopes: ["admin"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { user, host, includeRoles, summary } = UserPrivilegesSchema.parse(params);
        if (!user) {
          return formatHandlerErrorResponse(
            new ValidationError("Parameter 'user' (or 'userName') is required to prevent payload bloat."),
            { module: "security", tool: "mysql_security_user_privileges" },
          );
        }

        const userPrivileges = await collectUserPrivilegeRecords(adapter, user, host, includeRoles, summary);
        if (userPrivileges.length === 0) {
          let userExists = false;
          if (host !== "%") {
            const userCheck = await adapter.rawQuery(
              format("/* mcp-force-write */ SELECT User FROM mysql.user WHERE User = ? LIMIT 1", [user]),
            );
            userExists = Boolean(userCheck.rows && userCheck.rows.length > 0);
          }
          if (!userExists) {
            return formatHandlerErrorResponse(
              new ValidationError(`User '${user}' does not exist.`),
              { module: "security", tool: "mysql_security_user_privileges" },
            );
          }
        }
        return withTokenEstimate({
          success: true,
          data: { users: userPrivileges, count: userPrivileges.length, summary },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          module: "security",
          tool: "mysql_security_user_privileges",
        });
      }
    },
  };
}
