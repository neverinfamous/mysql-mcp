import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import {
  ConnectionPoolNameInputSchema,
  ConnectionPoolNameInputSchemaBase,
  RouterPoolStatusOutputSchema,
} from "../../schemas/router.js";
import { safeRouterFetch, validateRouterSegment } from "./utils.js";

export function createRouterPoolStatusTool(): ToolDefinition {
  return {
    name: "mysql_router_pool_status",
    title: "MySQL Router Pool Status",
    description:
      "Get MySQL Router connection pool status including idle and stashed server connections.",
    group: "router",
    inputSchema: ConnectionPoolNameInputSchemaBase,
    outputSchema: RouterPoolStatusOutputSchema,
    requiredScopes: ["read"],
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { poolName } = ConnectionPoolNameInputSchema.parse(params);
        validateRouterSegment(poolName, "poolName");
        const result = await safeRouterFetch(
          `/connection_pool/${encodeURIComponent(poolName)}/status`,
        );
        if (!result.success) {
          return result.response;
        }
        return withTokenEstimate({
          success: true,
          data: {
            poolName,
            status: result.data,
          },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
