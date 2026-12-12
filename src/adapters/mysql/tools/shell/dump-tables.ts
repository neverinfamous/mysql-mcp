/**
 * MySQL Shell - Dump Tables Tool
 */

import { withTokenEstimate } from "../core/error-helpers.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { validateWhereClause } from "../../../../utils/validators.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellDumpTablesInputSchema,
  ShellDumpTablesInputSchemaBase,
  ShellDumpTablesOutputSchema,
} from "../../schemas/shell/index.js";
import { escapeForJS, execShellJS, serializeForJS } from "./common.js";
import { resolveDumpOutputPath, formatShellDumpError } from "./backup-helpers.js";

/**
 * Dump specific tables
 */
export function createShellDumpTablesTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_dump_tables",
    title: "MySQL Shell Dump Tables",
    description:
      "Dump specific tables using util.dumpTables(). Creates a compressed, parallel dump of specified tables from a schema.",
    group: "shell",
    inputSchema: ShellDumpTablesInputSchemaBase,
    outputSchema: ShellDumpTablesOutputSchema,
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
        const parsed = ShellDumpTablesInputSchema.parse(params);
        if (parsed.tables.length === 0) {
          throw new ValidationError("At least one table name is required");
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
        if (parsed.where !== undefined && Object.keys(parsed.where).length > 0) {
          for (const cond of Object.values(parsed.where)) {
            validateWhereClause(cond);
          }
          const whereEntries = Object.entries(parsed.where)
            .map(([tbl, cond]) => {
              const fullTblName = tbl.includes(".") ? tbl : `${parsed.schema}.${tbl}`;
              return `"${escapeForJS(fullTblName)}": "${escapeForJS(cond)}"`;
            })
            .join(", ");
          options.push(`where: { ${whereEntries} }`);
        }
        if (!parsed.all) options.push("triggers: false");

        const optionsStr = options.length > 0 ? `, { ${options.join(", ")} }` : "";
        const jsCode = `return util.dumpTables("${escapeForJS(parsed.schema ?? "")}", ${serializeForJS(parsed.tables)}, "${escapedPath}"${optionsStr});`;
        const result = await execShellJS(jsCode, { timeout: 3600000 });

        return withTokenEstimate({
          success: true,
          data: {
            schema: parsed.schema,
            tables: parsed.tables,
            outputDir: finalOutputDir,
            where: parsed.where,
            dryRun: parsed.dryRun ?? false,
            triggersExcluded: !parsed.all,
            result,
          },
        });
      } catch (error) {
        return formatShellDumpError(error, "tables");
      }
    },
  };
}
