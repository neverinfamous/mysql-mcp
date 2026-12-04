import { isRecord } from "../../../../../utils/type-guards.js";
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
import {
  SummarySchemaBase,
  ClusterStatusOutputSchema,
} from "../../../schemas/cluster.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

function computeTopologyStatus(members: Record<string, unknown>[]): {
  status: string;
  topology: Record<string, unknown>;
} {
  const isOnline =
    members.length > 0 && members.some((m) => m["state"] === "ONLINE");
  const status = isOnline
    ? members.every((m) => m["state"] === "ONLINE")
      ? "OK"
      : "OK_PARTIAL"
    : "OFFLINE";
  const topology = members.reduce<Record<string, unknown>>((acc, m) => {
    acc[`${String(m["host"])}:${String(m["port"])}`] = {
      status: m["state"],
      role: m["role"],
    };
    return acc;
  }, {});
  return { status, topology };
}

function stripRouterConfiguration(
  cluster: Record<string, unknown> | null,
): void {
  if (cluster?.["router_options"] == null) return;
  try {
    const rawOpts: unknown =
      typeof cluster["router_options"] === "string"
        ? JSON.parse(cluster["router_options"])
        : cluster["router_options"];
    if (!isRecord(rawOpts)) return;
    const opts = rawOpts;
    delete opts["Configuration"];
    cluster["router_options"] = opts;
  } catch {
    // Keep original if parsing fails
  }
}

async function executeClusterStatus(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { summary } = SummarySchemaBase.parse(params ?? {});
    const schemaCheck = await adapter.executeReadQuery(`/* readonly */
                (SELECT SCHEMA_NAME
                FROM information_schema.SCHEMATA
                WHERE SCHEMA_NAME = 'mysql_innodb_cluster_metadata')
            `);

    if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
      return formatHandlerErrorResponse(
        new ExtensionNotAvailableError("InnoDB Cluster"),
      );
    }

    const clusterResult = await adapter.executeReadQuery(`/* readonly */
                (SELECT cluster_id, cluster_name, description, cluster_type, primary_mode
                FROM mysql_innodb_cluster_metadata.clusters
                LIMIT 1)
            `);
    const clusterBasic = clusterResult.rows?.[0];

    const instanceResult = await adapter.executeReadQuery(`/* readonly */
                (SELECT COUNT(*) as count
                FROM mysql_innodb_cluster_metadata.instances)
            `);
    const routerResult = await adapter.executeReadQuery(`/* readonly */
                (SELECT COUNT(*) as count
                FROM mysql_innodb_cluster_metadata.routers)
            `);
    const grResult = await adapter.executeReadQuery(`/* readonly */
        (SELECT MEMBER_HOST as host, MEMBER_PORT as port, MEMBER_STATE as state, MEMBER_ROLE as role
        FROM performance_schema.replication_group_members)
    `);

    const { status, topology } = computeTopologyStatus(grResult.rows ?? []);
    const instanceCount = Number(instanceResult.rows?.[0]?.["count"] ?? 0);
    const routerCount = Number(routerResult.rows?.[0]?.["count"] ?? 0);
    const isInnoDBCluster = clusterBasic?.["cluster_type"] === "gr";

    if (summary) {
      return withTokenEstimate({
        success: true,
        data: {
          isInnoDBCluster,
          cluster: clusterBasic ?? null,
          instanceCount,
          routerCount,
          status,
          topology,
        },
      });
    }

    const fullClusterResult = await adapter.executeReadQuery(`/* readonly */
                SELECT *
                FROM mysql_innodb_cluster_metadata.clusters
                LIMIT 1
            `);
    const cluster = fullClusterResult.rows?.[0] ?? null;
    stripRouterConfiguration(cluster);

    return withTokenEstimate({
      success: true,
      data: {
        isInnoDBCluster,
        cluster,
        instanceCount,
        routerCount,
        status,
        topology,
      },
    });
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }
}

export function createClusterStatusTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_cluster_status",
    title: "MySQL Cluster Status",
    description:
      "Get overall InnoDB Cluster status (requires mysql_innodb_cluster_metadata schema).",
    group: "cluster",
    inputSchema: SummarySchemaBase,
    outputSchema: ClusterStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeClusterStatus(adapter, params),
  };
}
