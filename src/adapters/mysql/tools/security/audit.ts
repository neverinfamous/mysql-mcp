/**
 * MySQL Security - Audit Log Tools
 *
 * Tools for security auditing and compliance.
 * Re-exports firewall tools from ./firewall.js for backwards compatibility.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt, escapeLikeParam } from "../../../../utils/validators.js";
import { z, ZodError } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { SecurityAuditOutputSchema } from "../../schemas/security.js";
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
import { sanitizeLogValue } from "../../../../utils/log-sanitizer.js";

export {
  createSecurityFirewallStatusTool,
  createSecurityFirewallRulesTool,
} from "./firewall.js";

const AuditLogSchemaBase = z
  .object({
    limit: z.unknown().optional().describe("Maximum number of records"),
    count: z.unknown().optional().describe("Alias for limit"),
    user: z.unknown().optional().describe("Filter by username"),
    userName: z.unknown().optional().describe("Alias for user"),
    username: z.unknown().optional().describe("Alias for user"),
    eventType: z
      .unknown()
      .optional()
      .describe(
        'Filter by event type (e.g., "Execute", "Ping", "begin"). Uses LIKE matching against performance_schema EVENT_NAME.',
      ),
    event: z.unknown().optional().describe("Alias for eventType"),
    startTime: z.unknown().optional().describe("Start time filter (ISO 8601)"),
    time: z.unknown().optional().describe("Alias for startTime"),
  })
  .strict();

const AuditLogSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val !== "object" || val === null) return val;
    const raw = { ...(isRecord(val) ? val : {}) };
    const limit = raw["limit"] ?? raw["count"];
    const user = raw["user"] ?? raw["username"] ?? raw["userName"];
    const eventType = raw["eventType"] ?? raw["event"];
    const startTime = raw["startTime"] ?? raw["time"];
    for (const alias of ["count", "username", "userName", "event", "time"]) {
      Reflect.deleteProperty(raw, alias);
    }
    if (limit !== undefined) raw["limit"] = limit;
    else Reflect.deleteProperty(raw, "limit");
    if (user !== undefined) raw["user"] = user;
    else Reflect.deleteProperty(raw, "user");
    if (eventType !== undefined) raw["eventType"] = eventType;
    else Reflect.deleteProperty(raw, "eventType");
    if (startTime !== undefined) raw["startTime"] = startTime;
    else Reflect.deleteProperty(raw, "startTime");
    return raw;
  },
  z
    .object({
      limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000)).default(5),
      user: z.string().max(128).optional(),
      eventType: z.string().max(128).optional(),
      startTime: z
        .string()
        .max(64)
        .refine((val) => !isNaN(Date.parse(val)), "Invalid date format")
        .optional(),
    })
    .strict()
    .refine(
      (d) =>
        Boolean(d.user?.trim() || d.eventType?.trim() || d.startTime?.trim()),
      {
        message:
          "At least one filter (user, eventType, or startTime) is required",
      },
    ),
);

async function queryPerformanceSchemaFallback(
  adapter: MySQLAdapter,
  limit: number,
  user?: string,
  eventType?: string,
  startTime?: string,
): Promise<ReturnType<typeof withTokenEstimate>> {
  let query = `
    SELECT
      e.EVENT_NAME AS event,
      e.OBJECT_TYPE AS objectType,
      e.OBJECT_NAME AS objectName,
      t.PROCESSLIST_USER AS user,
      t.PROCESSLIST_HOST AS host,
      e.TIMER_START AS startTime
    FROM performance_schema.events_statements_history e
    JOIN performance_schema.threads t
      ON e.THREAD_ID = t.THREAD_ID
  `;

  const conditions: string[] = [];
  const params: unknown[] = [];
  const filtersIgnored: string[] = [];
  if (user) {
    conditions.push("t.PROCESSLIST_USER LIKE ?");
    params.push(`%${escapeLikeParam(user)}%`);
  }
  if (eventType) {
    conditions.push("e.EVENT_NAME LIKE ?");
    params.push(`%${escapeLikeParam(eventType)}%`);
  }
  if (startTime) {
    filtersIgnored.push("startTime");
  }
  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }
  query += ` ORDER BY e.TIMER_START DESC LIMIT ${limit}`;

  const result = await adapter.executeReadQuery(query, params);
  const data: Record<string, unknown> = {
    source: "performance_schema",
    message:
      "Using performance_schema as fallback because audit_log is not available",
    events: sanitizeLogValue(result.rows ?? []),
    count: result.rows?.length ?? 0,
  };
  if (filtersIgnored.length > 0) {
    data["filtersIgnored"] = filtersIgnored;
    data["note"] =
      "startTime filter not applied: performance_schema uses picosecond counters, not ISO timestamps";
  }
  return withTokenEstimate({ success: true, data });
}

function mapAuditError(
  error: unknown,
): ReturnType<typeof formatHandlerErrorResponse> {
  if (error instanceof ZodError) {
    return formatHandlerErrorResponse(error, {
      module: "security",
      tool: "mysql_security_audit",
    });
  }
  if (error instanceof Error) {
    const lower = error.message.toLowerCase();
    if (lower.includes("access denied")) {
      return formatHandlerErrorResponse(
        new AuthorizationError(error.message),
        { module: "security", tool: "mysql_security_audit" },
      );
    }
    if (
      lower.includes("does not exist") ||
      lower.includes("er_no_such_table") ||
      lower.includes("proxysql error")
    ) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("audit_log", {
          plugin: "MySQL Enterprise Audit or Percona Audit plugin",
        }),
        { module: "security", tool: "mysql_security_audit" },
      );
    }
  }
  return formatHandlerErrorResponse(error, {
    module: "security",
    tool: "mysql_security_audit",
  });
}

/**
 * Query MySQL audit log (or performance_schema fallback when audit_log is absent).
 */
export function createSecurityAuditTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_security_audit",
    title: "MySQL Security Audit Log",
    description:
      "Query the MySQL audit log (requires Enterprise Audit or compatible plugin).",
    group: "security",
    inputSchema: AuditLogSchemaBase,
    outputSchema: SecurityAuditOutputSchema,
    requiredScopes: ["admin"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit, user, eventType, startTime } =
          AuditLogSchema.parse(params);

        const checkResult = await adapter.executeReadQuery(
          "SHOW TABLES IN mysql LIKE 'audit_log'",
        );
        if (!checkResult.rows || checkResult.rows.length === 0) {
          return await queryPerformanceSchemaFallback(
            adapter,
            limit,
            user,
            eventType,
            startTime,
          );
        }

        const conditions: string[] = [];
        const queryParams: unknown[] = [];
        if (user) {
          conditions.push("user LIKE ?");
          queryParams.push(`%${escapeLikeParam(user)}%`);
        }
        if (eventType) {
          conditions.push("event_type = ?");
          queryParams.push(eventType);
        }
        if (startTime) {
          conditions.push("timestamp >= ?");
          queryParams.push(startTime);
        }
        const whereClause =
          conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
        const result = await adapter.executeReadQuery(
          `SELECT * FROM mysql.audit_log${whereClause} ORDER BY timestamp DESC LIMIT ${limit}`,
          queryParams,
        );
        return withTokenEstimate({
          success: true,
          data: {
            source: "mysql.audit_log",
            events: (result.rows ?? []).map((row) => sanitizeLogValue(row)),
            count: result.rows?.length ?? 0,
          },
        });
      } catch (error: unknown) {
        return mapAuditError(error);
      }
    },
  };
}
