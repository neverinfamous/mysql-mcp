/**
 * MySQL Security - Firewall Tools
 *
 * Extracted from audit.ts for modularity.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt, escapeLikeParam } from "../../../../utils/validators.js";
import { z, ZodError } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  SecurityFirewallStatusOutputSchema,
  SecurityFirewallRulesOutputSchema,
} from "../../schemas/security.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import {
  AuthorizationError,
  ExtensionNotAvailableError,
} from "../../../../types/modules/errors.js";
import {
  sanitizeLogText,
  sanitizeLogValue,
  redactSensitiveVariableMap,
} from "../../../../utils/log-sanitizer.js";

const FirewallRulesSchemaBase = z
  .object({
    limit: z.unknown().optional().describe("Maximum number of records to return"),
    count: z.unknown().optional().describe("Alias for limit"),
    user: z.unknown().optional().describe("Filter by username"),
    userName: z.unknown().optional().describe("Alias for user"),
    username: z.unknown().optional().describe("Alias for user"),
    mode: z.unknown().optional().describe("Filter by mode"),
  })
  .strict();

const MODE_ALIAS_MAP: Record<string, string> = {
  BLOCK: "PROTECTING",
  DENY: "PROTECTING",
  ON: "PROTECTING",
  LOG: "DETECTING",
  WARN: "DETECTING",
  WARNING: "DETECTING",
  LEARNING: "RECORDING",
  RECORD: "RECORDING",
  DISABLED: "OFF",
  NONE: "OFF",
};

const FirewallRulesSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val !== "object" || val === null) return val;
    const raw = { ...(isRecord(val) ? val : {}) };
    const rawMode = raw["mode"];
    const mappedMode =
      typeof rawMode === "string"
        ? (MODE_ALIAS_MAP[rawMode.toUpperCase()] ?? rawMode.toUpperCase())
        : rawMode;
    const limit = raw["limit"] ?? raw["count"];
    const user = raw["user"] ?? raw["username"] ?? raw["userName"];
    for (const alias of ["count", "username", "userName"]) {
      Reflect.deleteProperty(raw, alias);
    }
    if (limit !== undefined) raw["limit"] = limit;
    else Reflect.deleteProperty(raw, "limit");
    if (user !== undefined) raw["user"] = user;
    else Reflect.deleteProperty(raw, "user");
    if (mappedMode !== undefined) raw["mode"] = mappedMode;
    else Reflect.deleteProperty(raw, "mode");
    return raw;
  },
  z
    .object({
      limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(50),
      user: z.string().max(128).optional(),
      mode: z.enum(["RECORDING", "PROTECTING", "DETECTING", "OFF"]).optional(),
    })
    .strict(),
);

function mapFirewallError(
  error: unknown,
  tool: string,
): ReturnType<typeof formatHandlerErrorResponse> {
  if (error instanceof ZodError) {
    return formatHandlerErrorResponse(error, { module: "security", tool });
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    const messageStr = error.message;
    const lower = messageStr.toLowerCase();
    if (lower.includes("access denied")) {
      return formatHandlerErrorResponse(new AuthorizationError(messageStr), {
        module: "security",
        tool,
      });
    }
    if (
      lower.includes("does not exist") ||
      lower.includes("er_no_such_table") ||
      lower.includes("proxysql error")
    ) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("firewall", {
          plugin: "MySQL Enterprise Firewall",
        }),
        { module: "security", tool },
      );
    }
  }
  return formatHandlerErrorResponse(error, { module: "security", tool });
}

async function queryFirewallPluginRows(adapter: MySQLAdapter): Promise<{
  rawRows: Record<string, unknown>[] | undefined;
  plugins: Record<string, unknown>[];
}> {
  const pluginResult = await adapter.executeReadQuery(
    "SELECT PLUGIN_NAME as Name, PLUGIN_STATUS as Status FROM information_schema.PLUGINS WHERE PLUGIN_NAME LIKE ?",
    ["%firewall%"],
  );
  const plugins = (pluginResult.rows ?? []).filter(
    (row) =>
      typeof row["Name"] === "string" &&
      row["Name"].length > 0 &&
      row["Name"].toLowerCase().includes("firewall"),
  );
  return { rawRows: pluginResult.rows, plugins };
}

const EMPTY_ARGS_SCHEMA = z.object({}).strict();

/**
 * Get MySQL Enterprise Firewall plugin status and variables.
 */
export function createSecurityFirewallStatusTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_firewall_status",
    title: "MySQL Firewall Status",
    description: "Get MySQL Enterprise Firewall plugin status.",
    group: "security",
    inputSchema: EMPTY_ARGS_SCHEMA,
    outputSchema: SecurityFirewallStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_ARGS_SCHEMA.parse(params);
        const { rawRows, plugins } = await queryFirewallPluginRows(adapter);

        if (plugins.length === 0) {
          return withTokenEstimate({
            success: true,
            data: {
              installed: false,
              message: "MySQL Enterprise Firewall is not installed",
              suggestion:
                'Install with: INSTALL PLUGIN mysql_firewall SONAME "firewall.so"',
            },
          });
        }

        const varsResult = await adapter.executeReadQuery(
          "SHOW VARIABLES LIKE 'mysql_firewall%'",
        );
        const variables: Record<string, string> = Object.fromEntries(
          (varsResult.rows ?? []).map((row) => {
            const rawVal = row["Value"];
            const valStr =
              typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean"
                ? sanitizeLogText(String(rawVal))
                : "";
            return [
              typeof row["Variable_name"] === "string"
                ? sanitizeLogText(row["Variable_name"])
                : "",
              valStr,
            ];
          }),
        );

        return withTokenEstimate({
          success: true,
          data: {
            installed: true,
            plugins: sanitizeLogValue(rawRows),
            configuration: redactSensitiveVariableMap(variables),
          },
        });
      } catch (error) {
        return mapFirewallError(error, "mysql_security_firewall_status");
      }
    },
  };
}

/**
 * List MySQL Enterprise Firewall allowlist rules and user modes.
 */
export function createSecurityFirewallRulesTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_firewall_rules",
    title: "MySQL Firewall Rules",
    description: "List MySQL Enterprise Firewall allowlist rules.",
    group: "security",
    inputSchema: FirewallRulesSchemaBase,
    outputSchema: SecurityFirewallRulesOutputSchema,
    requiredScopes: ["admin"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit, user, mode } = FirewallRulesSchema.parse(params);
        const { plugins } = await queryFirewallPluginRows(adapter);
        if (plugins.length === 0) {
          return formatHandlerErrorResponse(
            new ExtensionNotAvailableError("firewall", {
              plugin: "MySQL Enterprise Firewall",
            }),
            { module: "security", tool: "mysql_security_firewall_rules" },
          );
        }

        const conditions: string[] = [];
        const queryParams: unknown[] = [];
        if (user) {
          conditions.push("USERHOST LIKE ?");
          queryParams.push(`%${escapeLikeParam(user)}%`);
        }
        if (mode) {
          conditions.push("MODE = ?");
          queryParams.push(mode);
        }
        const whereClause =
          conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";

        const rulesParams: unknown[] = [];
        const rulesConditions: string[] = [];
        let rulesQuery = "SELECT w.USERHOST, w.RULE FROM mysql.firewall_whitelist w";
        if (mode) {
          rulesQuery += " JOIN mysql.firewall_users u ON w.USERHOST = u.USERHOST";
          rulesConditions.push("u.MODE = ?");
          rulesParams.push(mode);
        }
        if (user) {
          rulesConditions.push("w.USERHOST LIKE ?");
          rulesParams.push(`%${escapeLikeParam(user)}%`);
        }
        if (rulesConditions.length > 0) {
          rulesQuery += ` WHERE ${rulesConditions.join(" AND ")}`;
        }

        const [usersResult, rulesResult] = await Promise.all([
          adapter.executeReadQuery(
            `SELECT USERHOST, MODE FROM mysql.firewall_users${whereClause} LIMIT ${limit}`,
            queryParams,
          ),
          adapter.executeReadQuery(
            `${rulesQuery} LIMIT ${limit}`,
            rulesParams,
          ),
        ]);

        return withTokenEstimate({
          success: true,
          data: {
            users: sanitizeLogValue(usersResult.rows ?? []),
            rules: sanitizeLogValue(rulesResult.rows ?? []),
            userCount: usersResult.rows?.length ?? 0,
            ruleCount: rulesResult.rows?.length ?? 0,
          },
        });
      } catch (error) {
        return mapFirewallError(error, "mysql_security_firewall_rules");
      }
    },
  };
}
