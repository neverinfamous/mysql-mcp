/**
 * MySQL Performance Tools - Connection Analysis
 *
 * Detects unusual connection patterns: concentration by user/host,
 * idle connection buildup (Sleep command), and overall connection pressure.
 *
 * Tools:
 *   - mysql_detect_connection_spike: connection concentration detection
 */

import { ZodError } from "zod";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  DetectConnectionSpikeSchemaBase,
  DetectConnectionSpikeSchema,
  DetectConnectionSpikeOutputSchema,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { toNum, toStr, riskFromScore } from "./anomaly-detection.js";
import { READ_ONLY } from "../../../../utils/annotations.js";



// =============================================================================
// Tool Definition
// =============================================================================

interface ConnectionConcentration {
  dimension: string;
  value: string;
  count: number;
  percent: number;
}

const SYSTEM_USERS = new Set([
  "system user",
  "event_scheduler",
  "unauthenticated user",
]);

function collectConcentrations(
  counts: Map<string, number>,
  totalConnections: number,
  warningPercent: number,
  dimension: "user" | "host",
  label: "User" | "Host",
  concentrations: ConnectionConcentration[],
  warnings: string[],
): void {
  for (const [value, count] of counts.entries()) {
    const percent =
      totalConnections > 0
        ? Math.round((count / totalConnections) * 100 * 10) / 10
        : 0;
    if (percent >= warningPercent) {
      concentrations.push({ dimension, value, count, percent });
      warnings.push(
        `${label} '${value}' holds ${String(percent)}% of connections (${String(count)}/${String(totalConnections)})`,
      );
    }
  }
}

function evaluateIdleAndPressure(
  userProcesses: Record<string, unknown>[],
  totalConnections: number,
  usagePercent: number,
  concentrationCount: number,
  idleSeconds: number,
  windowMinutes: number,
  warnings: string[],
): ReturnType<typeof riskFromScore> {
  const idleRows = userProcesses.filter(
    (r) => toStr(r["COMMAND"]) === "Sleep",
  );
  if (idleRows.length > 0) {
    const longIdle = idleRows.filter((r) => toNum(r["TIME"]) > idleSeconds);
    if (longIdle.length > 0) {
      warnings.push(
        `${String(longIdle.length)} connection(s) sleeping for >${String(windowMinutes)} minutes — these hold resources unnecessarily`,
      );
    }
    if (idleRows.length >= 50 && idleRows.length / totalConnections > 0.5) {
      warnings.push(
        `${String(idleRows.length)} total sleeping connections — consider lowering wait_timeout`,
      );
    }
  }

  if (usagePercent >= 90) {
    warnings.push(
      `Critical connection pressure: ${String(usagePercent)}% of max_connections in use`,
    );
  } else if (usagePercent >= 80) {
    warnings.push(
      `High connection pressure: ${String(usagePercent)}% of max_connections in use`,
    );
  }

  let riskScore = 0;
  if (usagePercent >= 90) riskScore += 40;
  else if (usagePercent >= 80) riskScore += 25;
  else if (usagePercent >= 70) riskScore += 10;

  if (concentrationCount >= 2) riskScore += 30;
  else if (concentrationCount >= 1) riskScore += 15;

  if (idleRows.length >= 50) riskScore += 25;
  else if (idleRows.length >= 20) riskScore += 10;

  return riskFromScore(riskScore);
}

async function executeDetectConnectionSpike(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { warningPercent, windowMinutes } =
      DetectConnectionSpikeSchema.parse(params);
    const idleSeconds = windowMinutes * 60;

    const [processlistResult, maxResult] = await Promise.all([
      adapter.executeQuery(`
        SELECT ID, USER, HOST, DB, COMMAND, TIME, STATE
        FROM information_schema.PROCESSLIST
      `),
      adapter.executeQuery(`SHOW GLOBAL VARIABLES LIKE 'max_connections'`),
    ]);

    const userProcesses = (processlistResult.rows ?? []).filter(
      (r) => !SYSTEM_USERS.has(toStr(r["USER"])),
    );
    const totalConnections = userProcesses.length;
    const maxConnections = toNum(maxResult.rows?.[0]?.["Value"]);
    const usagePercent =
      maxConnections > 0
        ? Math.round((totalConnections / maxConnections) * 100 * 10) / 10
        : 0;

    const commandCounts = new Map<string, number>();
    const userCounts = new Map<string, number>();
    const hostCounts = new Map<string, number>();

    for (const p of userProcesses) {
      const cmd = toStr(p["COMMAND"], "Unknown");
      const user = toStr(p["USER"], "Unknown");
      const host = toStr(p["HOST"], "Unknown").split(":")[0] ?? "Unknown";
      commandCounts.set(cmd, (commandCounts.get(cmd) ?? 0) + 1);
      userCounts.set(user, (userCounts.get(user) ?? 0) + 1);
      hostCounts.set(host, (hostCounts.get(host) ?? 0) + 1);
    }

    const byState = Array.from(commandCounts.entries())
      .map(([state, count]) => ({ state, count }))
      .sort((a, b) => b.count - a.count);

    const concentrations: ConnectionConcentration[] = [];
    const warnings: string[] = [];
    collectConcentrations(
      userCounts, totalConnections, warningPercent, "user", "User", concentrations, warnings,
    );
    collectConcentrations(
      hostCounts, totalConnections, warningPercent, "host", "Host", concentrations, warnings,
    );

    const riskLevel = evaluateIdleAndPressure(
      userProcesses, totalConnections, usagePercent, concentrations.length, idleSeconds, windowMinutes, warnings,
    );
    const summary =
      warnings.length === 0
        ? `No connection anomalies detected (${String(totalConnections)}/${String(maxConnections)} connections, ${String(usagePercent)}% usage)`
        : `${String(warnings.length)} warning(s) detected: ${String(totalConnections)}/${String(maxConnections)} connections (${String(usagePercent)}% usage)`;

    const response = {
      success: true,
      data: {
        totalConnections,
        maxConnections,
        usagePercent,
        byState,
        concentrations,
        warnings,
        riskLevel,
        summary,
      },
    };
    const tokenEstimate = Math.ceil(
      Buffer.byteLength(JSON.stringify(response), "utf8") / 4,
    );
    return { ...response, metrics: { tokenEstimate } };
  } catch (error: unknown) {
    if (error instanceof ZodError) return formatHandlerErrorResponse(error);
    return formatHandlerErrorResponse(error);
  }
}

export function createDetectConnectionSpikeTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_detect_connection_spike",
    title: "Detect Connection Spike",
    description:
      "Detects unusual connection patterns by analyzing concentration by user, host, and state. Flags when a single user monopolizes the pool or idle connections accumulate.",
    inputSchema: DetectConnectionSpikeSchemaBase,
    outputSchema: DetectConnectionSpikeOutputSchema,
    group: "performance",
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeDetectConnectionSpike(adapter, params),
  };
}
