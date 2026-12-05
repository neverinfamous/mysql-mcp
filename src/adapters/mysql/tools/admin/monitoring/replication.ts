import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ReplicationStatusSchema, ReplicationStatusSchemaBase, ReplicationStatusOutputSchema } from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { isMysqlSyntaxError, isRecord } from "../../../../../utils/type-guards.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../../utils/log-sanitizer.js";

function buildReplicationResult(
  rows: Record<string, unknown>[] | undefined,
  summary: boolean,
  extractSummary: (row: Record<string, unknown>) => Record<string, unknown>,
): Record<string, unknown> {
  const first = rows?.[0];
  if (!first) {
    return withTokenEstimate({
      success: true,
      data: {
        configured: false,
        message: "Replication is not configured on this server",
      },
    });
  }
  const sanitizedFirst: Record<string, unknown> = { ...first };
  for (const k of ["Last_Error", "Last_SQL_Error", "Last_IO_Error", "last_error", "last_sql_error"] as const) {
    if (typeof sanitizedFirst[k] === "string") {
      sanitizedFirst[k] = sanitizeLogText(sanitizedFirst[k]);
    }
  }
  const sanitized = sanitizeLogValue(sanitizedFirst);
  const safeRow = isRecord(sanitized) ? sanitized : sanitizedFirst;
  return withTokenEstimate({
    success: true,
    data: {
      configured: true,
      status: summary ? extractSummary(safeRow) : safeRow,
      ...(summary ? { summary: true } : {}),
    },
  });
}

export function createReplicationStatusTool(
  adapter: MySQLAdapter,
): ToolDefinition {

  /** Extract key metrics from raw SHOW REPLICA STATUS row */
  function extractReplicationSummary(
    row: Record<string, unknown>,
  ): Record<string, unknown> {
    // Field names differ between MySQL versions (Slave_ vs Replica_)
    return {
      ioRunning:
        row["Replica_IO_Running"] ??
        row["Slave_IO_Running"] ??
        row["replica_io_running"],
      sqlRunning:
        row["Replica_SQL_Running"] ??
        row["Slave_SQL_Running"] ??
        row["replica_sql_running"],
      secondsBehind:
        row["Seconds_Behind_Master"] ??
        row["Seconds_Behind_Source"] ??
        row["seconds_behind_master"] ??
        row["seconds_behind_source"],
      lastError:
        row["Last_Error"] ?? row["Last_SQL_Error"] ?? row["last_error"] ?? row["last_sql_error"],
      lastErrno:
        row["Last_Errno"] ?? row["Last_SQL_Errno"] ?? row["last_errno"] ?? row["last_sql_errno"],
      sourceHost:
        row["Master_Host"] ?? row["Source_Host"] ?? row["master_host"] ?? row["source_host"],
      sourcePort:
        row["Master_Port"] ?? row["Source_Port"] ?? row["master_port"] ?? row["source_port"],
      executedGtidSet: row["Executed_Gtid_Set"] ?? row["executed_gtid_set"],
      retrievedGtidSet: row["Retrieved_Gtid_Set"] ?? row["retrieved_gtid_set"],
      channelName: row["Channel_Name"] ?? row["channel_name"],
    };
  }

  return {
    name: "mysql_replication_status",
    title: "MySQL Replication Status",
    description:
      "Show replication slave/replica status. Use summary=true for key metrics only.",
    group: "monitoring",
    inputSchema: ReplicationStatusSchemaBase,
    outputSchema: ReplicationStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { summary } = ReplicationStatusSchema.parse(params);

        let result;
        try {
          result = await adapter.executeReadQuery("SHOW REPLICA STATUS");
        } catch (err: unknown) {
          if (!isMysqlSyntaxError(err)) {
            throw err;
          }
          result = await adapter.executeReadQuery("SHOW SLAVE STATUS");
        }
        return buildReplicationResult(
          result.rows,
          summary,
          extractReplicationSummary,
        );
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
