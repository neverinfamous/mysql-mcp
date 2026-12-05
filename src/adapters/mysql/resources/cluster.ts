/**
 * MySQL Resource - Cluster
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import { logger } from "../../../utils/logger.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

export function createClusterResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://cluster",
    name: "Cluster Status",
    title: "MySQL Group Replication / InnoDB Cluster",
    description: "Group Replication and InnoDB Cluster status overview",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.7,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      try {
        // Fetch Group Replication group name and cluster members in parallel
        const [grSettled, membersSettled] = await Promise.allSettled([
          adapter.executeReadQuery(
            "SHOW VARIABLES LIKE 'group_replication_group_name'",
          ),
          adapter.executeReadQuery(`
                    SELECT 
                        MEMBER_ID as id,
                        MEMBER_HOST as host,
                        MEMBER_PORT as port,
                        MEMBER_STATE as state,
                        MEMBER_ROLE as role,
                        MEMBER_VERSION as version
                    FROM performance_schema.replication_group_members
                `),
        ]);

        if (grSettled.status === "rejected") {
          throw grSettled.reason;
        }

        const grRow = grSettled.value.rows?.[0];
        const groupNameVal = grRow?.["Value"];
        const groupName =
          typeof groupNameVal === "string" ? groupNameVal : null;

        if (groupName === null || groupName === "") {
          return {
            groupReplicationEnabled: false,
            message: "Group Replication is not configured",
          };
        }

        if (membersSettled.status === "rejected") {
          throw membersSettled.reason;
        }

        const members = membersSettled.value.rows ?? [];
        const primaryRow = members.find((r) => r["role"] === "PRIMARY");

        return {
          groupReplicationEnabled: true,
          groupName,
          memberCount: members.length,
          members,
          primary: primaryRow
            ? `${String(primaryRow["host"])}:${String(primaryRow["port"])}`
            : null,
        };
      } catch (err) {
        logger.warn("Cluster resource query failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          groupReplicationEnabled: false,
          message: "Unable to retrieve cluster information",
          suggestion:
            "Group Replication may not be configured or insufficient privileges",
        };
      }
    },
  };
}
