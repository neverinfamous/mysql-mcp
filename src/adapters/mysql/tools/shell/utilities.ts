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
import { getShellConfig, escapeForJS, execMySQLShell, cleanShellStderr } from "./common.js";

interface UpgradeCheckPayload {
  errorCount?: number;
  warningCount?: number;
  noticeCount?: number;
  checksPerformed?: { status?: string; detectedProblems?: unknown[]; description?: string }[];
  targetVersion?: string;
  serverVersion?: string;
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

  let checkResult: unknown;
  if (rawResult.stdout) {
    const lines = rawResult.stdout.trim().split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const candidate = lines.slice(i).join("\n").trim();
      if (!candidate.startsWith("{")) continue;
      try {
        checkResult = JSON.parse(candidate) as unknown;
        break;
      } catch {
        // Keep scanning backward for JSON start line
      }
    }
  }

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
          options.push(`targetVersion: ${JSON.stringify(targetVersion)}`);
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
