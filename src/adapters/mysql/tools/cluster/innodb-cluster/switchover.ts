import { z } from "zod";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ExtensionNotAvailableError } from "../../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../../core/error-helpers.js";
import { ClusterSwitchoverOutputSchema } from "../../../schemas/cluster.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

const SwitchoverInputSchema = z
  .object({})
  .strict()
  .describe(
    "Note: This tool ONLY performs switchover analysis and recommendations. It does NOT execute a switchover. It takes NO parameters. Any passed arguments will be rejected.",
  );

interface SwitchoverCandidate {
  memberId: unknown;
  host: unknown;
  port: unknown;
  version: unknown;
  txQueue: number;
  applierQueue: number;
  suitability: "GOOD" | "ACCEPTABLE" | "NOT_RECOMMENDED";
  reason: string;
}

function evaluateSwitchoverCandidates(
  onlineSecondaries: Record<string, unknown>[],
): SwitchoverCandidate[] {
  const candidates: SwitchoverCandidate[] = onlineSecondaries.map((sec) => {
    const txQueue = Number(sec["txQueue"] ?? 0);
    const applierQueue = Number(sec["applierQueue"] ?? 0);
    const totalQueue = txQueue + applierQueue;

    let suitability: "GOOD" | "ACCEPTABLE" | "NOT_RECOMMENDED";
    let reason: string;

    if (totalQueue === 0) {
      suitability = "GOOD";
      reason = "Fully synchronized";
    } else if (totalQueue < 100) {
      suitability = "ACCEPTABLE";
      reason = `Minor lag: ${String(totalQueue)} transactions pending`;
    } else {
      suitability = "NOT_RECOMMENDED";
      reason = `Significant lag: ${String(totalQueue)} transactions pending`;
    }

    return {
      memberId: sec["memberId"],
      host: sec["host"],
      port: sec["port"],
      version: sec["version"],
      txQueue,
      applierQueue,
      suitability,
      reason,
    };
  });

  const order = { GOOD: 0, ACCEPTABLE: 1, NOT_RECOMMENDED: 2 };
  candidates.sort((a, b) => order[a.suitability] - order[b.suitability]);
  return candidates;
}

async function executeClusterSwitchover(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    SwitchoverInputSchema.parse(params ?? {});
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }

  try {
    const pluginResult = await adapter.executeQuery("SHOW PLUGINS");
    const grPlugin = pluginResult.rows?.find(
      (row) => row["Name"] === "group_replication",
    );
    if (grPlugin?.["Status"] !== "ACTIVE") {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("Group Replication"),
      );
    }

    const membersResult = await adapter.executeQuery(`
            SELECT 
                m.MEMBER_ID as memberId,
                m.MEMBER_HOST as host,
                m.MEMBER_PORT as port,
                m.MEMBER_STATE as state,
                m.MEMBER_ROLE as role,
                m.MEMBER_VERSION as version,
                s.COUNT_TRANSACTIONS_IN_QUEUE as txQueue,
                s.COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE as applierQueue
            FROM performance_schema.replication_group_members m
            LEFT JOIN performance_schema.replication_group_member_stats s
                ON m.MEMBER_ID = s.MEMBER_ID
        `);

    const members = membersResult.rows ?? [];
    const onlineSecondaries = members.filter(
      (m) => m["state"] === "ONLINE" && m["role"] === "SECONDARY",
    );
    const candidates = evaluateSwitchoverCandidates(onlineSecondaries);

    const rawPrimary = members.find((m) => m["role"] === "PRIMARY");
    const currentPrimary = rawPrimary
      ? {
          ...rawPrimary,
          txQueue: Number(rawPrimary["txQueue"] ?? 0),
          applierQueue: Number(rawPrimary["applierQueue"] ?? 0),
        }
      : null;

    const firstCandidate = candidates[0];
    const parsed = ClusterSwitchoverOutputSchema.parse({
      success: true,
      data: {
        currentPrimary,
        candidates,
        recommendedTarget:
          candidates.length > 0 &&
          firstCandidate &&
          firstCandidate.suitability !== "NOT_RECOMMENDED"
            ? firstCandidate
            : null,
        canSwitchover: candidates.some(
          (c) => c.suitability !== "NOT_RECOMMENDED",
        ),
        warning:
          onlineSecondaries.length === 0
            ? "No online secondaries available for switchover."
            : candidates.every((c) => c.suitability === "NOT_RECOMMENDED")
              ? "All secondaries have significant replication lag. Switchover not recommended."
              : undefined,
      },
    });
    return withTokenEstimate(parsed);
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

export function createClusterSwitchoverTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_cluster_switchover",
    title: "MySQL Cluster Switchover Analysis",
    description:
      "Analyze cluster state and provide switchover recommendations. Note: This tool does NOT execute a switchover.",
    group: "cluster",
    inputSchema: SwitchoverInputSchema,
    outputSchema: ClusterSwitchoverOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeClusterSwitchover(adapter, params),
  };
}
