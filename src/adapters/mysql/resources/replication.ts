/**
 * MySQL Resource - Replication
 *
 * Replication status, lag monitoring, and GTID information.
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

function isMysqlSyntaxError(err: unknown): boolean {
  if (err === null || typeof err !== "object") {
    return false;
  }
  const e = err as { errno?: unknown; code?: unknown; message?: unknown };
  return (
    e.code === "ER_PARSE_ERROR" ||
    e.errno === 1064 ||
    (typeof e.message === "string" && e.message.toLowerCase().includes("syntax"))
  );
}

async function queryWithLegacyFallback(
  adapter: MySQLAdapter,
  primarySql: string,
  legacySql: string,
): Promise<Record<string, unknown>[]> {
  try {
    const result = await adapter.executeQuery(primarySql);
    return result.rows ?? [];
  } catch (err: unknown) {
    if (!isMysqlSyntaxError(err)) {
      return [];
    }
    try {
      const legacyResult = await adapter.executeQuery(legacySql);
      return legacyResult.rows ?? [];
    } catch {
      return [];
    }
  }
}

export function createReplicationResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://replication",
    name: "Replication Status",
    title: "MySQL Replication Status",
    description: "Replication status, lag monitoring, and GTID information",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.6,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      const replicaRows = await queryWithLegacyFallback(
        adapter,
        "SHOW REPLICA STATUS",
        "SHOW SLAVE STATUS",
      );
      const replicaStatus: Record<string, unknown> | null =
        replicaRows[0] ?? null;

      const sourceRows = await queryWithLegacyFallback(
        adapter,
        "SHOW BINARY LOG STATUS",
        "SHOW MASTER STATUS",
      );
      const sourceStatus: Record<string, unknown> | null =
        sourceRows[0] ?? null;

      // Get GTID info if available
      const gtidInfo: Record<string, string> = {};
      try {
        const gtidResult = await adapter.executeQuery(`
                    SHOW GLOBAL VARIABLES WHERE Variable_name IN (
                        'gtid_mode', 'gtid_executed', 'gtid_purged', 'enforce_gtid_consistency'
                    )
                `);
        for (const row of gtidResult.rows ?? []) {
          gtidInfo[row["Variable_name"] as string] = row["Value"] as string;
        }
      } catch {
        // GTID may not be available
      }

      // Get connected replicas if this is a source
      const replicas: unknown[] = await queryWithLegacyFallback(
        adapter,
        "SHOW REPLICAS",
        "SHOW SLAVE HOSTS",
      );

      // Determine role
      let role = "standalone";
      if (replicaStatus) {
        role = sourceStatus ? "replica-source" : "replica";
      } else if (sourceStatus) {
        role = "source";
      }

      return {
        role,
        source: sourceStatus
          ? {
              file: sourceStatus["File"],
              position: sourceStatus["Position"],
              binlog_do_db: sourceStatus["Binlog_Do_DB"],
              binlog_ignore_db: sourceStatus["Binlog_Ignore_DB"],
            }
          : null,
        replica: replicaStatus
          ? {
              source_host:
                replicaStatus["Source_Host"] ?? replicaStatus["Master_Host"],
              source_port:
                replicaStatus["Source_Port"] ?? replicaStatus["Master_Port"],
              io_running:
                replicaStatus["Replica_IO_Running"] ??
                replicaStatus["Slave_IO_Running"],
              sql_running:
                replicaStatus["Replica_SQL_Running"] ??
                replicaStatus["Slave_SQL_Running"],
              seconds_behind:
                replicaStatus["Seconds_Behind_Source"] ??
                replicaStatus["Seconds_Behind_Master"],
              last_error: replicaStatus["Last_Error"],
              relay_log_file: replicaStatus["Relay_Log_File"],
              relay_log_pos: replicaStatus["Relay_Log_Pos"],
            }
          : null,
        gtid: gtidInfo,
        connected_replicas: replicas,
      };
    },
  };
}
