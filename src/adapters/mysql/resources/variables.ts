/**
 * MySQL Resource - Variables
 */
import { getString } from "../../../utils/type-guards.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

export function createVariablesResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://variables",
    name: "Server Variables",
    title: "MySQL Server Variables",
    description: "MySQL server configuration variables",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.6,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      const result = await adapter.executeReadQuery("SHOW GLOBAL VARIABLES");
      const variables: Record<string, string> = {};
      for (const row of result.rows ?? []) {
        variables[getString(row, "Variable_name")] = getString(row, "Value");
      }
      return { variables };
    },
  };
}
