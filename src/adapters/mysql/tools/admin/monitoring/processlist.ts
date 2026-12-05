import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  ShowProcesslistSchema,
  ShowProcesslistSchemaBase,
  ShowProcesslistOutputSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../../../../../utils/sql-secret-redactor.js";
import { isRecord } from "../../../../../utils/type-guards.js";

export function createShowProcesslistTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_show_processlist",
    title: "MySQL Show Processlist",
    description: "Show all running processes and queries.",
    group: "monitoring",
    inputSchema: ShowProcesslistSchemaBase,
    outputSchema: ShowProcesslistOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { full, limit, summary } = ShowProcesslistSchema.parse(params);
        const sql = full ? "SHOW FULL PROCESSLIST" : "SHOW PROCESSLIST";
        const result = await adapter.executeReadQuery(sql);
        const allRows = result.rows ?? [];
        const totalAvailable = allRows.length;
        
        let data: Record<string, unknown> = {};
        
        if (summary) {
          const stateMap = new Map<string, number>();
          const commandMap = new Map<string, number>();
          for (const row of allRows) {
            const rawState = row["State"] ?? row["STATE"] ?? row["state"] ?? "";
            const rawCommand = row["Command"] ?? row["COMMAND"] ?? row["command"] ?? "Unknown";
            const state = typeof rawState === "string" || typeof rawState === "number" || typeof rawState === "boolean" ? sanitizeLogText(String(rawState)) : "";
            const command = typeof rawCommand === "string" || typeof rawCommand === "number" || typeof rawCommand === "boolean" ? sanitizeLogText(String(rawCommand)) : "Unknown";
            const stateKey = state.trim() || "None";
            stateMap.set(stateKey, (stateMap.get(stateKey) ?? 0) + 1);
            commandMap.set(command, (commandMap.get(command) ?? 0) + 1);
          }
          data = {
            processes: [],
            count: allRows.length,
            totalAvailable,
            summary: {
              byState: Object.fromEntries(stateMap),
              byCommand: Object.fromEntries(commandMap),
            },
          };
        } else {
          const limited = totalAvailable > limit;
          const rawProcesses = limited ? allRows.slice(0, limit) : allRows;
          const processes = rawProcesses.map((row) => {
            const copy: Record<string, unknown> = { ...row };
            for (const infoKey of ["Info", "info", "INFO"] as const) {
              if (typeof copy[infoKey] === "string") {
                copy[infoKey] = redactSqlCredentials(copy[infoKey]);
              }
            }
            const sanitized = sanitizeLogValue(copy);
            return isRecord(sanitized) ? sanitized : copy;
          });
          data = {
            processes,
            count: processes.length,
            ...(limited ? { limited: true, totalAvailable } : {}),
          };
        }
        
        return withTokenEstimate({
          success: true,
          data,
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
