/**
 * MySQL Shell - Import Table Tool
 */

import { formatHandlerErrorResponse, withTokenEstimate } from "../core/error-helpers.js";
import {
  ErrorCategory,
  MySQLMcpError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { SCOPES, hasScope } from "../../../../auth/scopes.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellImportTableInputSchema,
  ShellImportTableInputSchemaBase,
  ShellImportTableOutputSchema,
} from "../../schemas/shell/index.js";
import { execShellJS, serializeForJS } from "./common.js";
import { resolveTransferInputFile, formatDataTransferError } from "./data-transfer-helpers.js";

async function executeShellImportTable(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = ShellImportTableInputSchema.parse(params);
    // [BOUNDARY]: Defaults to "write" scope, but updateServerSettings runs SET GLOBAL local_infile = ON and escalates to "admin".
    if (parsed.updateServerSettings) {
      const authCtx = getAuthContext();
      if (authCtx !== undefined && !hasScope(authCtx.scopes, SCOPES.ADMIN)) {
        return formatHandlerErrorResponse(
          new MySQLMcpError(
            "Insufficient OAuth scope: enabling updateServerSettings requires 'admin' scope.",
            "AUTHORIZATION_ERROR",
            ErrorCategory.AUTHORIZATION,
            {
              suggestion:
                "Request an OAuth token with 'admin' scope, or omit updateServerSettings.",
            },
          ),
        );
      }
    }
    const { finalInputPath, escapedPath } = await resolveTransferInputFile(
      adapter,
      parsed.inputPath,
      parsed.inputUrl,
      true,
    );

    const options: string[] = [];
    const effectiveSchema =
      parsed.schema && parsed.schema.trim() !== ""
        ? parsed.schema
        : adapter.getDefaultDatabase?.();
    if (effectiveSchema) options.push(`schema: ${serializeForJS(effectiveSchema)}`);
    options.push(`table: ${serializeForJS(parsed.table)}`);
    if (parsed.threads !== undefined) options.push(`threads: ${parsed.threads}`);
    if (parsed.skipRows !== undefined) options.push(`skipRows: ${parsed.skipRows}`);
    if (parsed.columns && parsed.columns.length > 0) {
      options.push(`columns: ${serializeForJS(parsed.columns)}`);
    }
    if (parsed.fieldsTerminatedBy) {
      options.push(`fieldsTerminatedBy: ${serializeForJS(parsed.fieldsTerminatedBy)}`);
    }
    if (parsed.fieldsEnclosedBy) {
      options.push(`fieldsEnclosedBy: ${serializeForJS(parsed.fieldsEnclosedBy)}`);
    }
    if (parsed.linesTerminatedBy) {
      options.push(`linesTerminatedBy: ${serializeForJS(parsed.linesTerminatedBy)}`);
    }

    const setLocalInfileClient = `
      try { shell.options.set("localInfile", true); } catch(e) {}
      try { shell.options['localInfile'] = true; } catch(e) {}
    `;
    const jsCode = parsed.updateServerSettings
      ? `session.runSql("SET GLOBAL local_infile = ON"); ${setLocalInfileClient} return util.importTable("${escapedPath}", { ${options.join(", ")} });`
      : `${setLocalInfileClient} return util.importTable("${escapedPath}", { ${options.join(", ")} });`;

    const result = await execShellJS(jsCode);
    return withTokenEstimate({
      success: true,
      data: {
        inputPath: finalInputPath,
        schema: parsed.schema,
        table: parsed.table,
        localInfileEnabled: parsed.updateServerSettings,
        result,
      },
    });
  } catch (error) {
    return formatDataTransferError(error, "import_table");
  }
}

/**
 * Import table from file
 */
export function createShellImportTableTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_import_table",
    title: "MySQL Shell Import Table",
    description:
      "Parallel table import using util.importTable(). For CSV files, explicitly set fieldsTerminatedBy to ',' as the delimiter is not auto-detected. Target table must already exist.",
    group: "shell",
    inputSchema: ShellImportTableInputSchemaBase,
    outputSchema: ShellImportTableOutputSchema,
    requiredScopes: ["write"],
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: (params: unknown, _context: RequestContext) =>
      executeShellImportTable(adapter, params),
  };
}
