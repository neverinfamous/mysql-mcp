/**
 * MySQL Shell - Restore and Scripting Tools
 *
 * Tools for restoring dumps and running custom scripts.
 */

import { promises as fs } from "fs";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  ValidationError,
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { assertSafeIoPathAsync } from "../../../../utils/security-utils.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ShellLoadDumpInputSchema,
  ShellLoadDumpInputSchemaBase,
  ShellRunScriptInputSchema,
  ShellRunScriptInputSchemaBase,
  ShellLoadDumpOutputSchema,
  ShellRunScriptOutputSchema,
} from "../../schemas/shell/index.js";
import {
  getShellConfig,
  execShellJS,
  execMySQLShell,
  mapHostPathToContainer,
  cleanShellStderr,
  serializeForJS,
} from "./common.js";
import {
  mapLoadDumpError,
  resolveDumpDirectory,
  executeLoadDumpDryRun,
  executeInlineShellScript,
} from "./restore-helpers.js";

function buildLoadDumpJsCode(
  escapedPath: string,
  parsed: ReturnType<typeof ShellLoadDumpInputSchema.parse>,
): string {
  const options: string[] = [];
  if (parsed.threads) options.push(`threads: ${parsed.threads}`);
  if (parsed.dryRun) options.push("dryRun: true");
  if (parsed.includeSchemas && parsed.includeSchemas.length > 0) {
    options.push(`includeSchemas: ${serializeForJS(parsed.includeSchemas)}`);
  }
  if (parsed.excludeSchemas && parsed.excludeSchemas.length > 0) {
    options.push(`excludeSchemas: ${serializeForJS(parsed.excludeSchemas)}`);
  }
  if (parsed.includeTables && parsed.includeTables.length > 0) {
    options.push(`includeTables: ${serializeForJS(parsed.includeTables)}`);
  }
  if (parsed.excludeTables && parsed.excludeTables.length > 0) {
    options.push(`excludeTables: ${serializeForJS(parsed.excludeTables)}`);
  }
  if (parsed.ignoreExistingObjects) options.push("ignoreExistingObjects: true");
  if (parsed.ignoreVersion) options.push("ignoreVersion: true");
  if (parsed.resetProgress) options.push("resetProgress: true");

  const optionsStr = options.length > 0 ? `, { ${options.join(", ")} }` : "";
  if (parsed.updateServerSettings && !parsed.dryRun) {
    return `session.runSql("SET GLOBAL local_infile = ON"); return util.loadDump("${escapedPath}"${optionsStr});`;
  }
  return `return util.loadDump("${escapedPath}"${optionsStr});`;
}

/**
 * Load dump to instance
 */
export function createShellLoadDumpTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_load_dump",
    title: "MySQL Shell Load Dump",
    description:
      "Load a MySQL Shell dump using util.loadDump(). Restores data from a dump created by dumpInstance, dumpSchemas, or dumpTables. Supports parallel loading.",
    group: "shell",
    inputSchema: ShellLoadDumpInputSchemaBase,
    outputSchema: ShellLoadDumpOutputSchema,
    requiredScopes: ["admin"],
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ShellLoadDumpInputSchema.parse(params);
        const finalInputDir = parsed.inputDir ?? parsed.inputUrl ?? parsed.dumpDir;
        if (!finalInputDir) {
          throw new ValidationError("inputDir or inputUrl is required");
        }

        const escapedPath = await resolveDumpDirectory(adapter, finalInputDir);
        const jsCode = buildLoadDumpJsCode(escapedPath, parsed);

        if (parsed.dryRun) {
          return await executeLoadDumpDryRun(
            jsCode,
            finalInputDir,
            parsed.updateServerSettings,
          );
        }

        const result = await execShellJS(jsCode, { timeout: 3600000 });
        adapter.clearSchemaCache();
        return withTokenEstimate({
          success: true,
          data: {
            inputDir: finalInputDir,
            dryRun: false,
            localInfileEnabled: parsed.updateServerSettings,
            result,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(mapLoadDumpError(error));
      }
    },
  };
}

function resolveScriptLanguage(language: string): { langFlag: string; ext: string } | null {
  switch (language) {
    case "js":
    case "javascript":
      return { langFlag: "--js", ext: "js" };
    case "py":
    case "python":
      return { langFlag: "--py", ext: "py" };
    case "sql":
      return { langFlag: "--sql", ext: "sql" };
    default:
      return null;
  }
}

export function createShellRunScriptTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysqlsh_run_script",
    title: "MySQL Shell Run Script",
    description:
      "Execute a JavaScript, Python, or SQL script via MySQL Shell. Provides access to X DevAPI, AdminAPI, and all MySQL Shell features. NOTE: The script executes inside the MySQL Shell process, so file access inside the script is not restricted by allowedIoRoots. Use carefully.",
    group: "shell",
    inputSchema: ShellRunScriptInputSchemaBase,
    outputSchema: ShellRunScriptOutputSchema,
    requiredScopes: ["admin"],
    annotations: {
      readOnlyHint: false,
      openWorldHint: true,
      destructiveHint: true,
      sensitiveHint: false,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { script, scriptPath, language, dryRun, timeout } =
          ShellRunScriptInputSchema.parse(params);
        const resolvedLang = resolveScriptLanguage(language);
        if (!resolvedLang) {
          return formatHandlerErrorResponse(new ValidationError("Invalid language"));
        }

        if (scriptPath) {
          await assertSafeIoPathAsync(scriptPath, adapter.getAllowedIoRoots(), false);
          try {
            const stat = await fs.stat(scriptPath);
            if (!stat.isFile()) throw new Error("not a file");
          } catch {
            throw new MySQLMcpError(
              `Script file not found or is a directory: ${scriptPath}`,
              "VALIDATION_ERROR",
              ErrorCategory.VALIDATION,
            );
          }
        }

        if (dryRun) {
          return withTokenEstimate({
            success: true,
            data: { language, exitCode: 0, stdout: "Dry run successful", stderr: "" },
          });
        }

        const config = getShellConfig();
        const result = scriptPath
          ? await execMySQLShell(
              ["--uri", config.connectionUri, resolvedLang.langFlag, "--file", mapHostPathToContainer(scriptPath).replace(/\\/g, "/")],
              { timeout },
            )
          : await executeInlineShellScript(resolvedLang.langFlag, resolvedLang.ext, script, timeout);

        const cleanStderr = result.stderr ? cleanShellStderr(result.stderr) : "";
        if (result.exitCode !== 0) {
          throw new MySQLMcpError(
            cleanStderr || `Script failed with exit code ${result.exitCode}`,
            "QUERY_ERROR",
            ErrorCategory.QUERY,
            { details: { language, exitCode: result.exitCode, stdout: result.stdout, stderr: cleanStderr } },
          );
        }

        adapter.clearSchemaCache();
        return withTokenEstimate({
          success: true,
          data: { language, exitCode: result.exitCode, stdout: result.stdout, stderr: cleanStderr },
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
