/**
 * MySQL Resource - Status
 */
import { getString } from "../../../utils/type-guards.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

export function createStatusResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://status",
    name: "Server Status",
    title: "MySQL Server Status",
    description: "MySQL server status metrics",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.7,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      const result = await adapter.executeReadQuery("SHOW GLOBAL STATUS");
      const status: Record<string, string> = {};
      for (const row of result.rows ?? []) {
        status[getString(row, "Variable_name")] = getString(row, "Value");
      }
      return { status };
    },
  };
}
