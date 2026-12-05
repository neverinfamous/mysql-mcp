/**
 * MySQL Resource - Replication
 *
 * Replication status, lag monitoring, and GTID information.
 */
import { getString, isMysqlSyntaxError } from "../../../utils/type-guards.js";
import { logger } from "../../../utils/logger.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

const legacyFallbackCache = new WeakMap<MySQLAdapter, Set<string>>();

async function queryWithLegacyFallback(
  adapter: MySQLAdapter,
  primarySql: string,
  legacySql: string,
  warnings: string[],
): Promise<Record<string, unknown>[]> {
  let adapterFallbacks = legacyFallbackCache.get(adapter);
  if (adapterFallbacks?.has(primarySql)) {
    try {
      const legacyResult = await adapter.executeReadQuery(legacySql);
      return legacyResult.rows ?? [];
    } catch (legacyErr: unknown) {
      const msg =
        legacyErr instanceof Error ? legacyErr.message : String(legacyErr);
      logger.warn(`Replication fallback query failed: ${legacySql}`, {
        module: "RESOURCES",
        error: msg,
      });
      warnings.push(`${legacySql}: ${msg}`);
      return [];
    }
  }

  try {
    const result = await adapter.executeReadQuery(primarySql);
    return result.rows ?? [];
  } catch (err: unknown) {
    if (!isMysqlSyntaxError(err)) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`Replication query failed: ${primarySql}`, {
        module: "RESOURCES",
        error: msg,
      });
      warnings.push(`${primarySql}: ${msg}`);
      return [];
    }
    if (!adapterFallbacks) {
      adapterFallbacks = new Set<string>();
      legacyFallbackCache.set(adapter, adapterFallbacks);
    }
    adapterFallbacks.add(primarySql);
    try {
      const legacyResult = await adapter.executeReadQuery(legacySql);
      return legacyResult.rows ?? [];
    } catch (legacyErr: unknown) {
      const msg = legacyErr instanceof Error ? legacyErr.message : String(legacyErr);
      logger.warn(`Replication fallback query failed: ${legacySql}`, {
        module: "RESOURCES",
        error: msg,
      });
      warnings.push(`${legacySql}: ${msg}`);
      return [];
    }
  }
}

async function fetchGtidInfo(
  adapter: MySQLAdapter,
  warnings: string[],
): Promise<Record<string, string>> {
  const gtidInfo: Record<string, string> = {};
  try {
    const gtidResult = await adapter.executeReadQuery(`
      SHOW GLOBAL VARIABLES WHERE Variable_name IN (
        'gtid_mode', 'gtid_executed', 'gtid_purged', 'enforce_gtid_consistency'
      )
    `);
    for (const row of gtidResult.rows ?? []) {
      gtidInfo[getString(row, "Variable_name")] = getString(row, "Value");
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn("GTID variable lookup failed", {
      module: "RESOURCES",
      error: msg,
    });
    warnings.push(`GTID status unavailable: ${msg}`);
  }
  return gtidInfo;
}

function formatReplicaStatus(
  replicaStatus: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!replicaStatus) return null;
  return {
    source_host: replicaStatus["Source_Host"] ?? replicaStatus["Master_Host"],
    source_port: replicaStatus["Source_Port"] ?? replicaStatus["Master_Port"],
    io_running: replicaStatus["Replica_IO_Running"] ?? replicaStatus["Slave_IO_Running"],
    sql_running: replicaStatus["Replica_SQL_Running"] ?? replicaStatus["Slave_SQL_Running"],
    seconds_behind:
      replicaStatus["Seconds_Behind_Source"] ?? replicaStatus["Seconds_Behind_Master"],
    last_error: replicaStatus["Last_Error"],
    relay_log_file: replicaStatus["Relay_Log_File"],
    relay_log_pos: replicaStatus["Relay_Log_Pos"],
  };
}

async function handleReplicationResource(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  const warnings: string[] = [];
  const [replicaRows, sourceRows, gtidInfo, replicas] = await Promise.all([
    queryWithLegacyFallback(
      adapter,
      "SHOW REPLICA STATUS",
      "SHOW SLAVE STATUS",
      warnings,
    ),
    queryWithLegacyFallback(
      adapter,
      "SHOW BINARY LOG STATUS",
      "SHOW MASTER STATUS",
      warnings,
    ),
    fetchGtidInfo(adapter, warnings),
    queryWithLegacyFallback(
      adapter,
      "SHOW REPLICAS",
      "SHOW SLAVE HOSTS",
      warnings,
    ),
  ]);
  const replicaStatus: Record<string, unknown> | null = replicaRows[0] ?? null;
  const sourceStatus: Record<string, unknown> | null = sourceRows[0] ?? null;

  let role = "standalone";
  if (replicaStatus) role = sourceStatus ? "replica-source" : "replica";
  else if (sourceStatus) role = "source";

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
    replica: formatReplicaStatus(replicaStatus),
    gtid: gtidInfo,
    connected_replicas: replicas,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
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
    handler: (_uri: string, _context: RequestContext) =>
      handleReplicationResource(adapter),
  };
}
