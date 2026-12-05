/**
 * MySQL Resource - Processlist
 */
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

export function createProcesslistResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://processlist",
    name: "Active Processes",
    title: "MySQL Active Processes",
    description: "Currently running queries and connections",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.8,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      const result = await adapter.executeReadQuery(
        "SELECT ID AS Id, USER AS User, HOST AS Host, DB AS db, COMMAND AS Command, TIME AS Time, STATE AS State, LEFT(INFO, 1000) AS Info FROM information_schema.PROCESSLIST LIMIT 200",
      );
      return { processes: result.rows ?? [] };
    },
  };
}
