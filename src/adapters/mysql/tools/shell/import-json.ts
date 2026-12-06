/**
 * MySQL Shell - Import JSON Tool (X Protocol)
 */

import { withTokenEstimate } from "../core/error-helpers.js";
import { parseShellJsonLine } from "../../../../utils/type-guards.js";
import {
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellImportJSONInputSchema,
  ShellImportJSONInputSchemaBase,
  ShellImportJSONOutputSchema,
} from "../../schemas/shell/index.js";
import { getShellConfig, executeWrappedShellScript, cleanShellStderr, serializeForJS, type ExecResult } from "./common.js";
import { resolveTransferInputFile, formatDataTransferError } from "./data-transfer-helpers.js";

function mapImportJsonErrorMessage(errorMsg: string): MySQLMcpError {
  if (
    errorMsg.includes("MySQL Error 2006") ||
    errorMsg.includes("server has gone away") ||
    errorMsg.includes("MySQL Error 2002") ||
    errorMsg.includes("No connection could be made")
  ) {
    return new MySQLMcpError(errorMsg, "CONNECTION_ERROR", ErrorCategory.CONNECTION, {
      details: { protocol: "X Protocol" },
      recoverable: true,
    });
  }
  return new MySQLMcpError(errorMsg, "QUERY_ERROR", ErrorCategory.QUERY, {
    details: { protocol: "X Protocol" },
  });
}

function parseImportJsonResult(rawResult: ExecResult): unknown {
  if (rawResult.stderr.includes("Access denied") || rawResult.stderr.includes("1045")) {
    throw new MySQLMcpError("X Protocol authentication failed.", "AUTHENTICATION_ERROR", ErrorCategory.AUTHENTICATION, {
      suggestion: `The user may not have access via X Protocol (port ${process.env["MYSQL_XPORT"] ?? "33060"}). Verify: 1) X Plugin is enabled, 2) User has proper grants, 3) Authentication plugin is compatible (mysql_native_password or caching_sha2_password).`,
      details: { protocol: "X Protocol" },
    });
  }

  const lines = rawResult.stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]?.trim();
    if (!trimmed?.startsWith("{")) continue;
    const parsed = parseShellJsonLine(trimmed);
    if (parsed === null) continue;
    if (!parsed.success) {
      throw mapImportJsonErrorMessage(parsed.error ?? "Unknown MySQL Shell error");
    }
    return parsed.result ?? { raw: rawResult.stdout, stderr: rawResult.stderr };
  }

  if (rawResult.exitCode !== 0) {
    const stderrText =
      cleanShellStderr(rawResult.stderr || rawResult.stdout || "MySQL Shell import failed") ||
      "MySQL Shell import failed";
    throw mapImportJsonErrorMessage(stderrText);
  }
  return { raw: rawResult.stdout };
}

/**
 * Import JSON documents
 */
export function createShellImportJSONTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_import_json",
    title: "MySQL Shell Import JSON",
    description:
      "Import JSON documents from a file using util.importJson(). Supports NDJSON (one JSON object per line) and multi-line JSON objects (not JSON arrays). REQUIRES X Protocol (port 33060).",
    group: "shell",
    inputSchema: ShellImportJSONInputSchemaBase,
    outputSchema: ShellImportJSONOutputSchema,
    requiredScopes: ["write"],
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ShellImportJSONInputSchema.parse(params);
        const config = getShellConfig();
        const { finalInputPath, escapedPath } = await resolveTransferInputFile(
          adapter,
          parsed.inputPath,
          parsed.inputUrl,
          true,
          { protocol: "X Protocol" },
        );

        const options: string[] = [];
        const effectiveSchema =
          parsed.schema && parsed.schema.trim() !== ""
            ? parsed.schema
            : adapter.getDefaultDatabase?.();
        if (effectiveSchema) options.push(`schema: ${serializeForJS(effectiveSchema)}`);
        if (parsed.tableColumn) {
          options.push(`table: ${serializeForJS(parsed.collection)}`, `tableColumn: ${serializeForJS(parsed.tableColumn)}`);
        } else {
          options.push(`collection: ${serializeForJS(parsed.collection)}`);
        }
        if (parsed.convertBsonTypes) options.push("convertBsonTypes: true");

        const jsCode = `return util.importJson("${escapedPath}", { ${options.join(", ")} });`;
        const wrappedCode = [
          "var __result__;",
          "try {",
          `  __result__ = (function() { ${jsCode} })();`,
          "  print(JSON.stringify({ success: true, result: __result__ }));",
          "} catch (e) {",
          "  print(JSON.stringify({ success: false, error: e.message }));",
          "}",
        ].join("\n");

        let rawResult: ExecResult;
        try {
          rawResult = await executeWrappedShellScript(config.xConnectionUri, wrappedCode);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new MySQLMcpError(`X Protocol connection failed: ${msg}.`, "CONNECTION_ERROR", ErrorCategory.CONNECTION, {
            suggestion: `Ensure MySQL X Plugin is enabled (port ${process.env["MYSQL_XPORT"] ?? "33060"}) and the user has access. Check: SHOW PLUGINS LIKE 'mysqlx';`,
            details: { protocol: "X Protocol" },
          });
        }

        const result = parseImportJsonResult(rawResult);
        return withTokenEstimate({
          success: true,
          data: {
            inputPath: finalInputPath,
            schema: parsed.schema,
            collection: parsed.collection,
            protocol: "X Protocol",
            result,
          },
        });
      } catch (error) {
        return formatDataTransferError(error, "import_json");
      }
    },
  };
}
