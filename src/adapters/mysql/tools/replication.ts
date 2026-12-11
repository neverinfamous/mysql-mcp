/**
 * MySQL Replication Tools
 *
 * Replication monitoring and management.
 * 5 tools: master_status, slave_status, binlog_events, gtid_status, replication_lag.
 */

import type { MySQLAdapter } from "../mysql-adapter/index.js";
import { getErrorCode, getOptionalString, isRecord, toFiniteNumber } from "../../../utils/type-guards.js";
import { escapeSqlStringLiteral } from "../../../utils/validators.js";
import { sanitizeLogText } from "../../../utils/log-sanitizer.js";
import { hasLegacyReplicationFallback, markLegacyReplicationFallback } from "../resources/replication.js";

function sanitizeReplicaStatusRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const k of ["Last_Error", "Last_IO_Error", "Last_SQL_Error", "last_error"] as const) {
    if (typeof out[k] === "string") {
      out[k] = sanitizeLogText(out[k]);
    }
  }
  return out;
}

/** [BOUNDARY] Narrow an unknown thrown value to the fields inspected here. */
function describeDbError(error: unknown): {
  code: string | undefined;
  errno: number | undefined;
  message: string | undefined;
} {
  const errno = isRecord(error) ? error["errno"] : undefined;
  const message = isRecord(error) ? error["message"] : undefined;
  return {
    code: getErrorCode(error),
    errno: typeof errno === "number" ? errno : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}
import type { ToolDefinition, RequestContext } from "../../../types/index.js";
import { ErrorCategory, MySQLMcpError } from "../../../types/index.js";
import {
  BinlogEventsSchemaBase,
  BinlogEventsSchema,
  MasterStatusOutputSchema,
  SlaveStatusOutputSchema,
  BinlogEventsOutputSchema,
  GtidStatusOutputSchema,
  ReplicationLagOutputSchema,
} from "../schemas/replication.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  stripErrorPrefix,
  withTokenEstimate,
} from "./core/error-helpers.js";
import { READ_ONLY } from "../../../utils/annotations.js";
import { logger } from "../../../utils/logger.js";

export function getReplicationTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createMasterStatusTool(adapter),
    createSlaveStatusTool(adapter),
    createBinlogEventsTool(adapter),
    createGtidStatusTool(adapter),
    createReplicationLagTool(adapter),
  ];
}

function createMasterStatusTool(adapter: MySQLAdapter): ToolDefinition {
  const handlerSchema = z.object({}).strict();
  const inputSchema = z.object({}).strict().describe("Note: This tool takes no parameters.");

  return {
    name: "mysql_master_status",
    title: "MySQL Master Status",
    description: "Get binary log position from master/source server.",
    group: "replication",
    inputSchema: inputSchema,
    outputSchema: MasterStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        handlerSchema.parse(_params);
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
      try {
        const sql = hasLegacyReplicationFallback(adapter, "SHOW BINARY LOG STATUS")
          ? "SHOW MASTER STATUS"
          : "SHOW BINARY LOG STATUS";
        const result = await adapter.executeReadQuery(sql);
        return withTokenEstimate({ success: true as const, data: { status: result.rows?.[0] } });
      } catch (error) {
        const e = describeDbError(error);
        if (e.code === "ER_PARSE_ERROR" || e.errno === 1064 || e.message?.toLowerCase().includes("syntax")) {
          markLegacyReplicationFallback(adapter, "SHOW BINARY LOG STATUS");
          try {
            const result = await adapter.executeReadQuery("SHOW MASTER STATUS");
            return withTokenEstimate({ success: true as const, data: { status: result.rows?.[0] } });
          } catch (error2) {
            return formatHandlerErrorResponse(
              new MySQLMcpError(
                `Failed to retrieve master status: ${stripErrorPrefix(error2 instanceof Error ? error2.message : String(error2))}`,
                "QUERY_ERROR",
                ErrorCategory.QUERY
              )
            );
          }
        }
        return formatHandlerErrorResponse(
          new MySQLMcpError(
            `Failed to retrieve binary log status: ${stripErrorPrefix(e.message || String(error))}`,
            "QUERY_ERROR",
            ErrorCategory.QUERY
          )
        );
      }
    },
  };
}

function createSlaveStatusTool(adapter: MySQLAdapter): ToolDefinition {
  const handlerSchema = z.object({
    channel: z.string().max(64).optional().describe("Optional replication channel name"),
  }).strict();
  const inputSchema = z.object({
    channel: z.string().max(64).optional().describe("Optional replication channel name"),
  }).strict();

  return {
    name: "mysql_slave_status",
    title: "MySQL Slave Status",
    description: "Get detailed replication slave/replica status.",
    group: "replication",
    inputSchema: inputSchema,
    outputSchema: SlaveStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (_params: unknown, _context: RequestContext) => {
      let channel: string | undefined;
      try {
        const parsed = handlerSchema.parse(_params);
        channel = parsed.channel;
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
      
      const channelClause =
        channel !== undefined && channel !== ""
          ? ` FOR CHANNEL '${escapeSqlStringLiteral(channel)}'`
          : "";

      try {
        const useLegacy = hasLegacyReplicationFallback(adapter, "SHOW REPLICA STATUS");
        const result = await adapter.executeReadQuery(
          `${useLegacy ? "SHOW SLAVE STATUS" : "SHOW REPLICA STATUS"}${channelClause}`,
        );
        const status = result.rows?.[0];
        if (status) {
          return withTokenEstimate({ success: true as const, data: { status: sanitizeReplicaStatusRow(status) } });
        }
      } catch (error) {
        const e = describeDbError(error);
        if (e.code === "ER_PARSE_ERROR" || e.errno === 1064 || e.message?.toLowerCase().includes("syntax")) {
          markLegacyReplicationFallback(adapter, "SHOW REPLICA STATUS");
          try {
            const result = await adapter.executeReadQuery(`SHOW SLAVE STATUS${channelClause}`);
            const status = result.rows?.[0];
            if (status) {
              const response = { success: true as const, data: { status: sanitizeReplicaStatusRow(status) } };
              return withTokenEstimate(response);
            }
          } catch (error2) {
            const e2 = describeDbError(error2);
            return formatHandlerErrorResponse(
              new MySQLMcpError(
                `Failed to retrieve slave status: ${stripErrorPrefix(e2.message ?? String(error2))}`,
                "QUERY_ERROR",
                ErrorCategory.QUERY
              )
            );
          }
        } else {
          return formatHandlerErrorResponse(
            new MySQLMcpError(
              `Failed to retrieve replica status: ${stripErrorPrefix(e.message ?? String(error))}`,
              "QUERY_ERROR",
              ErrorCategory.QUERY
            )
          );
        }
      }
      return withTokenEstimate({
        success: true as const,
        data: { configured: false },
      });
    },
  };
}

async function resolveEffectiveBinlogFile(
  adapter: MySQLAdapter,
  logFile: string | undefined,
): Promise<string | undefined> {
  if (logFile) return logFile;
  try {
    let masterResult;
    try {
      masterResult = await adapter.executeReadQuery("SHOW BINARY LOG STATUS");
    } catch (innerErr: unknown) {
      const innerInfo = describeDbError(innerErr);
      if (
        innerInfo.code === "ER_PARSE_ERROR" ||
        innerInfo.errno === 1064 ||
        innerInfo.message?.toLowerCase().includes("syntax")
      ) {
        masterResult = await adapter.executeReadQuery("SHOW MASTER STATUS");
      } else {
        throw innerErr;
      }
    }
    const firstRow = masterResult.rows?.[0];
    const currentFile = firstRow ? getOptionalString(firstRow, "File") : undefined;
    return currentFile || undefined;
  } catch (err: unknown) {
    logger.warn("Failed to resolve default binlog file; running SHOW BINLOG EVENTS without IN clause", {
      error: err instanceof Error ? err.message : String(err),
    });
    return undefined;
  }
}

async function executeBinlogEvents(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { logFile, position, limit } = BinlogEventsSchema.parse(params);

    if (limit === 0) {
      return withTokenEstimate({ success: true as const, data: { events: [] } });
    }

    const effectiveLogFile = await resolveEffectiveBinlogFile(adapter, logFile);
    const parts: string[] = [];
    if (effectiveLogFile) {
      parts.push(
        `IN '${escapeSqlStringLiteral(effectiveLogFile)}'`,
      );
    }
    if (position != null) {
      parts.push(`FROM ${position}`);
    }
    parts.push(`LIMIT ${limit}`);
    const sql = `SHOW BINLOG EVENTS ${parts.join(" ")}`;

    try {
      const result = await adapter.executeReadQuery(sql);
      const events = (result.rows ?? []).map((row: Record<string, unknown>) => {
        let info = typeof row["Info"] === "string" ? sanitizeLogText(row["Info"]) : row["Info"];
        if (typeof info === "string" && info.length > 50) {
          info = info.substring(0, 47) + "...";
        }
        return {
          pos: row["Pos"],
          type: row["Event_type"],
          end: row["End_log_pos"],
          info,
        };
      });
      return withTokenEstimate({ success: true as const, data: { events } });
    } catch (e) {
      const message = stripErrorPrefix(
        e instanceof Error ? e.message : String(e),
      );
      const targetFile = effectiveLogFile || logFile;
      if (
        targetFile &&
        // [BOUNDARY]: MySQL/ProxySQL drops the connection ("Connection lost") on invalid SHOW BINLOG EVENTS IN targets.
        (message.includes("Could not find target log") ||
          message.includes("Connection lost"))
      ) {
        return formatHandlerErrorResponse(
          new MySQLMcpError(
            `Binlog file '${targetFile}' not found (or server rejected file)`,
            "DOMAIN_ERROR",
            ErrorCategory.RESOURCE,
          ),
        );
      }
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Failed to read binlog events: ${message}`,
          "QUERY_ERROR",
          ErrorCategory.QUERY,
        ),
      );
    }
  } catch (e) {
    return formatHandlerErrorResponse(e);
  }
}

function createBinlogEventsTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_binlog_events",
    title: "MySQL Binlog Events",
    description:
      "View binary log events for point-in-time recovery or replication debugging.",
    group: "replication",
    inputSchema: BinlogEventsSchemaBase,
    outputSchema: BinlogEventsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeBinlogEvents(adapter, params),
  };
}

function createGtidStatusTool(adapter: MySQLAdapter): ToolDefinition {
  const handlerSchema = z.object({}).strict();
  const inputSchema = z.object({}).strict().describe("Note: This tool takes no parameters.");

  return {
    name: "mysql_gtid_status",
    title: "MySQL GTID Status",
    description: "Get Global Transaction ID (GTID) status for replication.",
    group: "replication",
    inputSchema: inputSchema,
    outputSchema: GtidStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        handlerSchema.parse(_params);
      } catch (e) {
        return formatHandlerErrorResponse(e);
      }
      try {
        const result = await adapter.executeReadQuery(
          "SHOW GLOBAL VARIABLES LIKE 'gtid_%'",
        );

        const rows = result.rows ?? [];
        const getValue = (name: string): unknown =>
          rows.find((r: Record<string, unknown>) => r["Variable_name"] === name)?.["Value"];

        const response = {
          success: true as const,
          data: {
            gtidExecuted: getValue("gtid_executed"),
            gtidPurged: getValue("gtid_purged"),
            gtidMode: getValue("gtid_mode"),
          },
        };
        return withTokenEstimate(response);
      } catch (e) {
        return formatHandlerErrorResponse(
          new MySQLMcpError(
            `Failed to retrieve GTID status: ${stripErrorPrefix(e instanceof Error ? e.message : String(e))}`,
            "QUERY_ERROR",
            ErrorCategory.QUERY
          )
        );
      }
    },
  };
}

const ReplicationLagChannelSchema = z
  .object({
    channel: z
      .string()
      .max(64)
      .optional()
      .describe("Optional replication channel name"),
  })
  .strict();

async function fetchLegacySlaveLag(
  adapter: MySQLAdapter,
  channelClause: string,
): Promise<unknown> {
  try {
    const result = await adapter.executeReadQuery(
      `SHOW SLAVE STATUS${channelClause}`,
    );
    const status = result.rows?.[0];
    if (status != null) {
      return withTokenEstimate({
        success: true as const,
        data: {
          lagSeconds: toFiniteNumber(status["Seconds_Behind_Master"]),
          ioRunning: status["Slave_IO_Running"],
          sqlRunning: status["Slave_SQL_Running"],
          lastError:
            typeof status["Last_Error"] === "string"
              ? sanitizeLogText(status["Last_Error"])
              : status["Last_Error"],
        },
      });
    }
    return withTokenEstimate({
      success: true as const,
      data: { lagSeconds: null },
    });
  } catch (error2) {
    const e2 = describeDbError(error2);
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        `Failed to retrieve slave status: ${stripErrorPrefix(e2.message || String(error2))}`,
        "QUERY_ERROR",
        ErrorCategory.QUERY,
      ),
    );
  }
}

async function executeReplicationLag(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  let channel: string | undefined;
  try {
    channel = ReplicationLagChannelSchema.parse(params).channel;
  } catch (e) {
    return formatHandlerErrorResponse(e);
  }
  const channelClause = channel
    ? ` FOR CHANNEL '${escapeSqlStringLiteral(channel)}'`
    : "";

  try {
    const useLegacy = hasLegacyReplicationFallback(adapter, "SHOW REPLICA STATUS");
    const result = await adapter.executeReadQuery(
      `${useLegacy ? "SHOW SLAVE STATUS" : "SHOW REPLICA STATUS"}${channelClause}`,
    );
    const status = result.rows?.[0];
    if (status != null) {
      return withTokenEstimate({
        success: true as const,
        data: {
          lagSeconds:
            toFiniteNumber(status["Seconds_Behind_Source"]) ??
            toFiniteNumber(status["Seconds_Behind_Master"]),
          ioRunning:
            status["Replica_IO_Running"] ?? status["Slave_IO_Running"],
          sqlRunning:
            status["Replica_SQL_Running"] ?? status["Slave_SQL_Running"],
          lastError:
            typeof status["Last_Error"] === "string"
              ? sanitizeLogText(status["Last_Error"])
              : status["Last_Error"],
        },
      });
    }
  } catch (error) {
    const e = describeDbError(error);
    if (
      e.code === "ER_PARSE_ERROR" ||
      e.errno === 1064 ||
      e.message?.toLowerCase().includes("syntax")
    ) {
      markLegacyReplicationFallback(adapter, "SHOW REPLICA STATUS");
      return fetchLegacySlaveLag(adapter, channelClause);
    }
    return formatHandlerErrorResponse(
      new MySQLMcpError(
        `Failed to retrieve replica status: ${stripErrorPrefix(e.message || String(error))}`,
        "QUERY_ERROR",
        ErrorCategory.QUERY,
      ),
    );
  }

  return withTokenEstimate({
    success: true as const,
    data: { lagSeconds: null },
  });
}

function createReplicationLagTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_replication_lag",
    title: "MySQL Replication Lag",
    description: "Calculate replication lag in seconds.",
    group: "replication",
    inputSchema: ReplicationLagChannelSchema,
    outputSchema: ReplicationLagOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeReplicationLag(adapter, params),
  };
}
