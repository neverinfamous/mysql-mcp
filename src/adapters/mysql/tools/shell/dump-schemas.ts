/**
 * MySQL Shell - Dump Schemas Tool
 */

import { withTokenEstimate } from "../core/error-helpers.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellDumpSchemasInputSchema,
  ShellDumpSchemasInputSchemaBase,
  ShellDumpSchemasOutputSchema,
} from "../../schemas/shell/index.js";
import { execShellJS, serializeForJS } from "./common.js";
import { resolveDumpOutputPath, formatShellDumpError } from "./backup-helpers.js";

/**
 * Dump selected schemas
 */
export function createShellDumpSchemasTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_dump_schemas",
    title: "MySQL Shell Dump Schemas",
    description:
      "Dump selected schemas using util.dumpSchemas(). Creates a compressed, parallel dump of specified schemas. Use for partial backups.",
    group: "shell",
    inputSchema: ShellDumpSchemasInputSchemaBase,
    outputSchema: ShellDumpSchemasOutputSchema,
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
        const parsed = ShellDumpSchemasInputSchema.parse(params);
        if (parsed.schemas.length === 0) {
          throw new ValidationError("At least one schema name is required");
        }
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
        if (parsed.includeTables && parsed.includeTables.length > 0) {
          options.push(`includeTables: ${serializeForJS(parsed.includeTables)}`);
        }
        if (parsed.excludeTables && parsed.excludeTables.length > 0) {
          options.push(`excludeTables: ${serializeForJS(parsed.excludeTables)}`);
        }
        if (parsed.ddlOnly) {
          options.push("ddlOnly: true", "events: false", "triggers: false", "routines: false");
        }

        const optionsStr = options.length > 0 ? `, { ${options.join(", ")} }` : "";
        const jsCode = `return util.dumpSchemas(${serializeForJS(parsed.schemas)}, "${escapedPath}"${optionsStr});`;
        const result = await execShellJS(jsCode, { timeout: 3600000 });

        return withTokenEstimate({
          success: true,
          data: {
            schemas: parsed.schemas,
            outputDir: finalOutputDir,
            dryRun: parsed.dryRun ?? false,
            ddlOnly: parsed.ddlOnly ?? false,
            result,
          },
        });
      } catch (error) {
        return formatShellDumpError(error, "schemas");
      }
    },
  };
}
