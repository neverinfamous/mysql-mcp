import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import { ServerHealthSchema, ServerHealthSchemaBase, ServerHealthOutputSchema } from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

function parseStatusNumber(value: unknown): number | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  return undefined;
}

async function handleServerHealth(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { summary } = ServerHealthSchema.parse(params);
    const health = await adapter.getHealth();

    if (summary || !health.connected) {
      return withTokenEstimate({
        success: true,
        data: {
          serverHealth: {
            connected: health.connected,
            latencyMs: health.latencyMs,
            version: health.version,
            error: health.error,
          },
          summary: true,
        },
      });
    }

    const uptimeResult = await adapter.executeReadQuery(
      "SHOW GLOBAL STATUS LIKE 'Uptime'",
    );
    const connectionsResult = await adapter.executeReadQuery(
      "SHOW GLOBAL STATUS LIKE 'Threads_connected'",
    );
    const queriesResult = await adapter.executeReadQuery(
      "SHOW GLOBAL STATUS LIKE 'Questions'",
    );

    return withTokenEstimate({
      success: true,
      data: {
        serverHealth: {
          ...health,
          uptime: parseStatusNumber(uptimeResult.rows?.[0]?.["Value"]),
          activeConnections: parseStatusNumber(
            connectionsResult.rows?.[0]?.["Value"],
          ),
          totalQueries: parseStatusNumber(queriesResult.rows?.[0]?.["Value"]),
        },
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

export function createServerHealthTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_server_health",
    title: "MySQL Server Health",
    description: "Get comprehensive server health information.",
    group: "monitoring",
    inputSchema: ServerHealthSchemaBase,
    outputSchema: ServerHealthOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleServerHealth(adapter, params),
  };
}
