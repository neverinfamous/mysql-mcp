/**
 * MySQL Performance Tools - Connection Analysis
 *
 * Detects unusual connection patterns: concentration by user/host,
 * idle connection buildup (Sleep command), and overall connection pressure.
 *
 * Tools:
 *   - mysql_detect_connection_spike: connection concentration detection
 */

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
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { toNum, toStr, riskFromScore } from "./anomaly-detection.js";
import { READ_ONLY } from "../../../../utils/annotations.js";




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
  idleCount: number,
  longIdleCount: number,
  totalConnections: number,
  usagePercent: number,
  concentrationCount: number,
  windowMinutes: number,
  warnings: string[],
): ReturnType<typeof riskFromScore> {
  if (idleCount > 0) {
    if (longIdleCount > 0) {
      warnings.push(
        `${String(longIdleCount)} connection(s) sleeping for >${String(windowMinutes)} minutes — these hold resources unnecessarily`,
      );
    }
    if (idleCount >= 50 && idleCount / totalConnections > 0.5) {
      warnings.push(
        `${String(idleCount)} total sleeping connections — consider lowering wait_timeout`,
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

  if (idleCount >= 50) riskScore += 25;
  else if (idleCount >= 20) riskScore += 10;

  return riskFromScore(riskScore);
}

function aggregateProcesslistRows(
  rows: readonly Record<string, unknown>[],
  idleSeconds: number,
): {
  commandCounts: Map<string, number>;
  userCounts: Map<string, number>;
  hostCounts: Map<string, number>;
  totalConnections: number;
  idleCount: number;
  longIdleCount: number;
} {
  const commandCounts = new Map<string, number>();
  const userCounts = new Map<string, number>();
  const hostCounts = new Map<string, number>();
  let totalConnections = 0;
  let idleCount = 0;
  let longIdleCount = 0;

  for (const p of rows) {
    const user = toStr(p["USER"], "Unknown");
    if (SYSTEM_USERS.has(user)) continue;
    const cnt = p["cnt"] !== undefined ? toNum(p["cnt"]) : 1;
    const cmd = toStr(p["COMMAND"], "Unknown");
    const host = toStr(p["HOST"], "Unknown").split(":")[0] ?? "Unknown";
    totalConnections += cnt;
    commandCounts.set(cmd, (commandCounts.get(cmd) ?? 0) + cnt);
    userCounts.set(user, (userCounts.get(user) ?? 0) + cnt);
    hostCounts.set(host, (hostCounts.get(host) ?? 0) + cnt);
    if (cmd === "Sleep") {
      idleCount += cnt;
      if (p["long_idle_cnt"] !== undefined) {
        longIdleCount += toNum(p["long_idle_cnt"]);
      } else if (toNum(p["TIME"]) > idleSeconds) {
        longIdleCount += cnt;
      }
    }
  }

  return { commandCounts, userCounts, hostCounts, totalConnections, idleCount, longIdleCount };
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
      adapter.executeReadQuery(
        `
        SELECT
          USER,
          SUBSTRING_INDEX(HOST, ':', 1) AS HOST,
          COMMAND,
          COUNT(*) AS cnt,
          SUM(CASE WHEN COMMAND = 'Sleep' AND TIME > ? THEN 1 ELSE 0 END) AS long_idle_cnt
        FROM information_schema.PROCESSLIST
        WHERE USER NOT IN ('system user', 'event_scheduler', 'unauthenticated user')
        GROUP BY USER, SUBSTRING_INDEX(HOST, ':', 1), COMMAND
      `,
        [idleSeconds],
      ),
      adapter.executeReadQuery(`SHOW GLOBAL VARIABLES LIKE 'max_connections'`),
    ]);

    const {
      commandCounts,
      userCounts,
      hostCounts,
      totalConnections,
      idleCount,
      longIdleCount,
    } = aggregateProcesslistRows(processlistResult.rows ?? [], idleSeconds);

    const maxConnections = toNum(maxResult.rows?.[0]?.["Value"]);
    const usagePercent =
      maxConnections > 0
        ? Math.round((totalConnections / maxConnections) * 100 * 10) / 10
        : 0;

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
      idleCount, longIdleCount, totalConnections, usagePercent, concentrations.length, windowMinutes, warnings,
    );
    const summary =
      warnings.length === 0
        ? `No connection anomalies detected (${String(totalConnections)}/${String(maxConnections)} connections, ${String(usagePercent)}% usage)`
        : `${String(warnings.length)} warning(s) detected: ${String(totalConnections)}/${String(maxConnections)} connections (${String(usagePercent)}% usage)`;

    return withTokenEstimate({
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
    });
  } catch (error: unknown) {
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
