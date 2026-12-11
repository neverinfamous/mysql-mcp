/**
 * MySQL Shell - Dump Instance Tool
 */

import { withTokenEstimate } from "../core/error-helpers.js";
import type { ToolDefinition, RequestContext } from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellDumpInstanceInputSchema,
  ShellDumpInstanceInputSchemaBase,
  ShellDumpInstanceOutputSchema,
} from "../../schemas/shell/index.js";
import { execShellJS, serializeForJS } from "./common.js";
import { resolveDumpOutputPath, formatShellDumpError } from "./backup-helpers.js";

/**
 * Dump entire MySQL instance
 */
export function createShellDumpInstanceTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_dump_instance",
    title: "MySQL Shell Dump Instance",
    description:
      "Dump entire MySQL instance using util.dumpInstance(). Creates a compressed, parallel dump of all schemas (excluding system schemas). Ideal for full backups and migrations.",
    group: "shell",
    inputSchema: ShellDumpInstanceInputSchemaBase,
    outputSchema: ShellDumpInstanceOutputSchema,
    requiredScopes: ["admin"],
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
      idempotentHint: true,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ShellDumpInstanceInputSchema.parse(params);
        const { finalOutputDir, escapedPath } = await resolveDumpOutputPath(
          adapter,
          parsed.outputDir,
          parsed.outputUrl,
        );

        const options: string[] = [];
        if (parsed.threads !== undefined) options.push(`threads: ${parsed.threads}`);
        if (parsed.compression && parsed.compression !== "zstd") {
          options.push(`compression: "${parsed.compression}"`);
        }
        if (parsed.dryRun) options.push("dryRun: true");
        if (parsed.includeSchemas && parsed.includeSchemas.length > 0) {
          options.push(`includeSchemas: ${serializeForJS(parsed.includeSchemas)}`);
        }
        if (parsed.excludeSchemas && parsed.excludeSchemas.length > 0) {
          options.push(`excludeSchemas: ${serializeForJS(parsed.excludeSchemas)}`);
        }
        if (!parsed.consistent) options.push("consistent: false");
        if (!parsed.users) options.push("users: false");

        const optionsStr = options.length > 0 ? `, { ${options.join(", ")} }` : "";
        const jsCode = `return util.dumpInstance("${escapedPath}"${optionsStr});`;
        const result = await execShellJS(jsCode, { timeout: 3600000 });

        return withTokenEstimate({
          success: true,
          data: {
            outputDir: finalOutputDir,
            dryRun: parsed.dryRun ?? false,
            result,
          },
        });
      } catch (error) {
        return formatShellDumpError(error, "instance");
      }
    },
  };
}
