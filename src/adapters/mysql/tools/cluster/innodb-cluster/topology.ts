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
import { ClusterTopologyOutputSchema } from "../../../schemas/cluster.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

const TopologyInputSchema = z.object({}).strict().describe("Takes no arguments.");

interface ClusterTopology {
  primary: Record<string, unknown>[];
  secondaries: Record<string, unknown>[];
  recovering: Record<string, unknown>[];
  offline: Record<string, unknown>[];
}

async function fetchMetadataOffline(
  adapter: MySQLAdapter,
  grMemberIds: Set<string>,
): Promise<{ hasMetadata: boolean; metadataOffline: Record<string, unknown>[] }> {
  try {
    const metaResult = await adapter.executeReadQuery(`
            SELECT 
                mysql_server_uuid as id,
                SUBSTRING_INDEX(address, ':', 1) as host,
                CAST(SUBSTRING_INDEX(address, ':', -1) AS UNSIGNED) as port
            FROM mysql_innodb_cluster_metadata.instances
        `);
    if (metaResult.rows && metaResult.rows.length > 0) {
      const metadataOffline = metaResult.rows
        .filter((i) => !grMemberIds.has(typeof i["id"] === "string" ? i["id"] : ""))
        .map((i) => ({
          id: i["id"],
          host: i["host"],
          port: i["port"],
          state: "OFFLINE",
          role: "NONE",
          version: null,
          source: "metadata",
        }));
      return { hasMetadata: true, metadataOffline };
    }
  } catch {
    // Cluster metadata not available; skip
  }
  return { hasMetadata: false, metadataOffline: [] };
}

function renderTopologyAscii(topology: ClusterTopology): string {
  let ascii = "=== MySQL Cluster Topology ===\n\n";

  if (topology.primary.length > 0) {
    ascii += "  PRIMARY:\n";
    for (const pm of topology.primary) {
      ascii += `    ★ ${String(pm["host"])}:${String(pm["port"])} (${String(pm["state"])})\n`;
    }
  }

  if (topology.secondaries.length > 0) {
    ascii += "\n  SECONDARY:\n";
    for (const sm of topology.secondaries) {
      ascii += `    ○ ${String(sm["host"])}:${String(sm["port"])} (${String(sm["state"])})\n`;
    }
  }

  if (topology.recovering.length > 0) {
    ascii += "\n  RECOVERING:\n";
    for (const rm of topology.recovering) {
      ascii += `    ⟳ ${String(rm["host"])}:${String(rm["port"])}\n`;
    }
  }

  if (topology.offline.length > 0) {
    ascii += "\n  OFFLINE/ERROR:\n";
    for (const om of topology.offline) {
      ascii += `    ✗ ${String(om["host"])}:${String(om["port"])} (${String(om["state"])})\n`;
    }
  }

  return ascii;
}

async function executeClusterTopology(adapter: MySQLAdapter): Promise<unknown> {
  try {
    const membersResult = await adapter.executeReadQuery(`
            SELECT 
                MEMBER_ID as id,
                MEMBER_HOST as host,
                MEMBER_PORT as port,
                MEMBER_STATE as state,
                MEMBER_ROLE as role,
                MEMBER_VERSION as version
            FROM performance_schema.replication_group_members
            ORDER BY MEMBER_ROLE DESC, MEMBER_HOST
        `);

    const members = membersResult.rows ?? [];
    const grMemberIds = new Set(
      members
        .map((m) => (typeof m["id"] === "string" ? m["id"] : ""))
        .filter(Boolean),
    );

    const { hasMetadata, metadataOffline } = await fetchMetadataOffline(
      adapter,
      grMemberIds,
    );

    if (members.length === 0 && !hasMetadata) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("InnoDB Cluster"),
      );
    }

    const topology: ClusterTopology = {
      primary: members.filter((m) => m["role"] === "PRIMARY" && m["state"] === "ONLINE"),
      secondaries: members.filter((m) => m["role"] === "SECONDARY" && m["state"] === "ONLINE"),
      recovering: members.filter((m) => m["state"] === "RECOVERING"),
      offline: [
        ...members.filter(
          (m) => m["state"] !== "ONLINE" && m["state"] !== "RECOVERING",
        ),
        ...metadataOffline,
      ],
    };

    const data = {
      topology,
      visualization: renderTopologyAscii(topology),
      totalMembers: members.length + metadataOffline.length,
      onlineMembers: members.filter((m) => m["state"] === "ONLINE").length,
    };
    return withTokenEstimate({ success: true, data });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

export function createClusterTopologyTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_cluster_topology",
    title: "MySQL Cluster Topology",
    description: "Get a visual representation of the cluster topology.",
    group: "cluster",
    inputSchema: TopologyInputSchema,
    outputSchema: ClusterTopologyOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        TopologyInputSchema.parse(params ?? {});
        return await executeClusterTopology(adapter);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
