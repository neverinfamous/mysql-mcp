/**
 * MySQL Shell - Utility Tools
 *
 * Tools for server maintenance and upgrade compatibility checking.
 */

import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { isRecord } from "../../../../utils/type-guards.js";
import {
  MySQLMcpError,
  ErrorCategory,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { ShellCheckUpgradeInputSchema, ShellCheckUpgradeInputSchemaBase, ShellCheckUpgradeOutputSchema } from "../../schemas/shell/index.js";
import { getShellConfig, escapeForJS, serializeForJS, execMySQLShell, cleanShellStderr } from "./common.js";

interface UpgradeCheckPayload {
  errorCount?: number;
  warningCount?: number;
  noticeCount?: number;
  checksPerformed?: { status?: string; detectedProblems?: unknown[]; description?: string }[];
  targetVersion?: string;
  serverVersion?: string;
}

function parseTrailingJsonObject(stdout: string): unknown {
  let end = stdout.length;
  while (end > 0 && stdout.charCodeAt(end - 1) <= 32) end--;
  if (end === 0) return undefined;

  const indentedStarts: number[] = [];
  let lineEnd = end;
  while (lineEnd > 0) {
    const nl = stdout.lastIndexOf("\n", lineEnd - 1);
    const lineStart = nl + 1;
    if (stdout.charCodeAt(lineStart) === 123) {
      try {
        return JSON.parse(stdout.slice(lineStart, end)) as unknown;
      } catch {
        // Keep scanning backward for JSON object start line
      }
    } else {
      let ws = lineStart;
      while (ws < lineEnd && stdout.charCodeAt(ws) <= 32) ws++;
      if (ws < lineEnd && stdout.charCodeAt(ws) === 123) {
        indentedStarts.push(ws);
      }
    }
    lineEnd = nl;
  }

  for (const start of indentedStarts) {
    try {
      return JSON.parse(stdout.slice(start, end)) as unknown;
    } catch {
      // Continue checking fallback indented candidate lines
    }
  }
  return undefined;
}

function parseUpgradeCheckResult(rawResult: {
  stdout: string;
  stderr: string;
  exitCode: number;
}): UpgradeCheckPayload {
  if (rawResult.exitCode !== 0) {
    const errorMsg =
      cleanShellStderr(rawResult.stderr || rawResult.stdout || "MySQL Shell command failed") ||
      "MySQL Shell command failed";
    if (errorMsg.includes("(ArgumentError)")) {
      const cleanMsg = errorMsg.replace(/\n\s*at\s+\(command line\):\d+.*$/s, "").trim();
      const err = new Error(cleanMsg);
      err.name = "ValidationError";
      throw err;
    }
    throw new Error(errorMsg);
  }

  const checkResult: unknown = rawResult.stdout
    ? parseTrailingJsonObject(rawResult.stdout)
    : undefined;

  if (checkResult === undefined || typeof checkResult !== "object" || checkResult === null) {
    throw new MySQLMcpError(
      "Failed to parse MySQL Shell upgrade check JSON output",
      "QUERY_ERROR",
      ErrorCategory.QUERY,
      {
        details: {
          rawStdout: rawResult.stdout.substring(0, 500),
          stderr: cleanShellStderr(rawResult.stderr),
        },
      },
    );
  }
  return checkResult;
}

function filterUpgradeChecks(
  checks: NonNullable<UpgradeCheckPayload["checksPerformed"]>,
  outputFormat: string,
): NonNullable<UpgradeCheckPayload["checksPerformed"]> {
  return checks.filter((check) => {
    const hasProblems = Array.isArray(check.detectedProblems) && check.detectedProblems.length > 0;
    if (hasProblems && outputFormat !== "TEXT") {
      const allProblems: unknown[] = check.detectedProblems ?? [];
      const errorsOnly = allProblems.filter(
        (p) => isRecord(p) && p["level"] === "Error",
      );
      if (allProblems.length > errorsOnly.length) {
        check.detectedProblems = errorsOnly;
        const omitted = allProblems.length - errorsOnly.length;
        check.description =
          (check.description ?? "") +
          ` [NOTE: ${omitted} Warnings/Notices omitted to save context space. Use outputFormat: "TEXT" to view them.]`;
      }
    }
    return check.status !== "OK" || hasProblems;
  });
}

/**
 * Check server upgrade compatibility
 */
export function createShellCheckUpgradeTool(): ToolDefinition {
  return {
    name: "mysqlsh_check_upgrade",
    title: "MySQL Shell Check Upgrade",
    description:
      "Check MySQL server upgrade compatibility using util.checkForServerUpgrade(). Identifies potential issues before upgrading to a newer MySQL version.",
    group: "shell",
    inputSchema: ShellCheckUpgradeInputSchemaBase,
    outputSchema: ShellCheckUpgradeOutputSchema,
    requiredScopes: ["read"],
    annotations: {
      readOnlyHint: true,
      openWorldHint: true,
      destructiveHint: false,
      sensitiveHint: false,
      idempotentHint: true,
    },
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { targetVersion, outputFormat } =
          ShellCheckUpgradeInputSchema.parse(params);
        const config = getShellConfig();
        const escapedUri = escapeForJS(config.connectionUri);

        const options: string[] = ['outputFormat: "JSON"'];
        if (targetVersion) {
          options.push(`targetVersion: ${serializeForJS(targetVersion)}`);
        }
        if (config.password) {
          options.push('password: os.getenv("MYSQL_PWD")');
        }

        const jsCode = `util.checkForServerUpgrade("${escapedUri}", { ${options.join(", ")} });`;
        const rawResult = await execMySQLShell(
          ["--uri", config.connectionUri, "--js", "-e", jsCode],
          { timeout: 120000 },
        );

        const typedResult = parseUpgradeCheckResult(rawResult);
        if (Array.isArray(typedResult.checksPerformed)) {
          typedResult.checksPerformed = filterUpgradeChecks(typedResult.checksPerformed, outputFormat);
        }

        return withTokenEstimate({
          success: true,
          data: {
            targetVersion: typedResult.targetVersion ?? targetVersion,
            serverVersion: typedResult.serverVersion,
            errorCount: typedResult.errorCount ?? 0,
            warningCount: typedResult.warningCount ?? 0,
            noticeCount: typedResult.noticeCount ?? 0,
            checksPerformed: typedResult.checksPerformed?.length ?? 0,
            upgradeCheck: typedResult,
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
