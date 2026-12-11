/**
 * MySQL Shell - Export Table Tool
 */

import * as path from "node:path";
import * as fsPromises from "node:fs/promises";
import { withTokenEstimate } from "../core/error-helpers.js";
import {
  ValidationError,
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { assertSafeIoPathAsync } from "../../../../utils/security-utils.js";
import { validateWhereClause } from "../../../../utils/validators.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellExportTableInputSchema,
  ShellExportTableInputSchemaBase,
  ShellExportTableOutputSchema,
} from "../../schemas/shell/index.js";
import { escapeForJS, execShellJS, mapHostPathToContainer, serializeForJS } from "./common.js";
import { formatDataTransferError } from "./data-transfer-helpers.js";

/**
 * Export table to file
 */
export function createShellExportTableTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_export_table",
    title: "MySQL Shell Export Table",
    description:
      "Export a MySQL table to a file using util.exportTable(). Supports CSV and TSV formats with WHERE clause filtering.",
    group: "shell",
    inputSchema: ShellExportTableInputSchemaBase,
    outputSchema: ShellExportTableOutputSchema,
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
        const { schema, table, outputPath, outputUrl, format, where } =
          ShellExportTableInputSchema.parse(params);

        const finalOutputPath = outputPath ?? outputUrl;
        if (!finalOutputPath) {
          throw new ValidationError("outputPath or outputUrl is required");
        }
        await assertSafeIoPathAsync(finalOutputPath, adapter.getAllowedIoRoots());

        const targetDir = path.dirname(path.resolve(finalOutputPath));
        try {
          await fsPromises.access(targetDir);
        } catch {
          throw new MySQLMcpError(
            "Output directory does not exist.",
            "VALIDATION_ERROR",
            ErrorCategory.VALIDATION,
            { suggestion: "Ensure the directory for the output file exists.", details: { outputDir: targetDir } },
          );
        }

        const resolvedPath = mapHostPathToContainer(finalOutputPath).replace(/\\/g, "/");
        const escapedPath = escapeForJS(resolvedPath);
        const options: string[] = [];
        if (format === "csv") {
          options.push('fieldsTerminatedBy: ","', 'fieldsEnclosedBy: \'"\'');
        }
        if (where) {
          validateWhereClause(where);
          options.push(`where: "${escapeForJS(where)}"`);
        }

        const optionsStr = options.length > 0 ? `, { ${options.join(", ")} }` : "";
        const target = schema ? serializeForJS(`${schema}.${table}`) : serializeForJS(table);
        const jsCode = `return util.exportTable(${target}, "${escapedPath}"${optionsStr});`;
        const result = await execShellJS(jsCode);

        return withTokenEstimate({
          success: true,
          data: { schema, table, outputPath: finalOutputPath, format, result },
        });
      } catch (error) {
        return formatDataTransferError(error, "export");
      }
    },
  };
}
