/**
 * MySQL Shell - Restore & Script Helpers
 */

import { promises as fs } from "fs";
import { join, resolve } from "path";
import * as os from "os";
import * as crypto from "crypto";
import { withTokenEstimate } from "../core/error-helpers.js";
import {
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import { assertSafeIoPathAsync } from "../../../../utils/security-utils.js";
import { parseShellJsonLine } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  getShellConfig,
  execMySQLShell,
  escapeForJS,
  mapHostPathToContainer,
  cleanShellStderr,
  type ExecResult,
} from "./common.js";
import { executeWrappedShellScript } from "./exec.js";

/** Map well-known MySQL Shell loadDump error messages to structured MySQLMcpError. */
export function mapLoadDumpError(error: unknown): unknown {
  const errorMessage = error instanceof Error ? error.message : String(error);

  if (
    errorMessage.includes("local_infile") ||
    errorMessage.includes("Loading local data is disabled")
  ) {
    return new MySQLMcpError(
      "Load failed: local_infile is disabled on the server.",
      "CONFIGURATION_ERROR",
      ErrorCategory.CONFIGURATION,
      { suggestion: "Set updateServerSettings: true (requires SUPER or SYSTEM_VARIABLES_ADMIN privilege), or manually run: SET GLOBAL local_infile = ON" },
    );
  }
  if (errorMessage.includes("Duplicate objects")) {
    return new MySQLMcpError(
      errorMessage,
      "CONFLICT_ERROR",
      ErrorCategory.QUERY,
      { suggestion: "Use ignoreExistingObjects: true to skip existing objects" },
    );
  }
  if (
    errorMessage.includes("No such file or directory") ||
    errorMessage.includes("Cannot open file")
  ) {
    return new MySQLMcpError(
      errorMessage,
      "VALIDATION_ERROR",
      ErrorCategory.VALIDATION,
      { suggestion: "Check that the dump directory contains valid dump files." },
    );
  }
  if (error instanceof MySQLMcpError) return error;
  return error;
}

/** Validate dump directory exists on host and return JS-escaped path. */
export async function resolveDumpDirectory(
  adapter: MySQLAdapter,
  finalInputDir: string,
): Promise<string> {
  await assertSafeIoPathAsync(finalInputDir, adapter.getAllowedIoRoots(), false);
  const hostResolvedPath = resolve(finalInputDir);
  try {
    const stat = await fs.stat(hostResolvedPath);
    if (!stat.isDirectory()) throw new Error("not a directory");
  } catch {
    throw new MySQLMcpError(
      `Dump path not found or is not a directory: ${finalInputDir}`,
      "VALIDATION_ERROR",
      ErrorCategory.VALIDATION,
    );
  }
  const resolvedPath = mapHostPathToContainer(finalInputDir).replace(/\\/g, "/");
  return escapeForJS(resolvedPath);
}

/** Execute util.loadDump dry-run and fail loudly if mysqlsh returns non-zero or error JSON. */
export async function executeLoadDumpDryRun(
  jsCode: string,
  finalInputDir: string,
  _updateServerSettings: boolean,
): Promise<Record<string, unknown>> {
  const config = getShellConfig();
  const wrappedCode = [
    "var __result__;",
    "try {",
    `  __result__ = (function() { ${jsCode} })();`,
    "  print(JSON.stringify({ success: true, result: __result__ }));",
    "} catch (e) {",
    "  print(JSON.stringify({ success: false, error: e.message }));",
    "}",
  ].join("\n");
  const rawResult = await executeWrappedShellScript(
    config.connectionUri,
    wrappedCode,
    { timeout: 3600000 },
  );
  const stderrClean = cleanShellStderr(rawResult.stderr);

  let foundSuccessJson = false;
  const lines = rawResult.stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmedLine = lines[i]?.trim();
    if (!trimmedLine?.startsWith("{")) continue;
    const parsed = parseShellJsonLine(trimmedLine);
    if (parsed === null) continue;
    if (!parsed.success) {
      const msg = typeof parsed.error === "string" ? parsed.error : "Unknown MySQL Shell error";
      throw mapLoadDumpError(new MySQLMcpError(msg, "QUERY_ERROR", ErrorCategory.QUERY));
    }
    foundSuccessJson = true;
    break;
  }

  if (rawResult.exitCode !== 0 && !foundSuccessJson) {
    throw mapLoadDumpError(
      new MySQLMcpError(
        stderrClean || rawResult.stdout.trim() || `Dry run failed with exit code ${rawResult.exitCode}`,
        "QUERY_ERROR",
        ErrorCategory.QUERY,
      ),
    );
  }

  return withTokenEstimate({
    success: true,
    data: {
      inputDir: finalInputDir,
      dryRun: true,
      localInfileEnabled: false,
      dryRunOutput: stderrClean || undefined,
    },
  });
}

/** Execute inline script without creating workspace-local .agents/scratch leftovers. */
export async function executeInlineShellScript(
  langFlag: string,
  ext: string,
  script: string,
  timeout: number | undefined,
): Promise<ExecResult> {
  const config = getShellConfig();
  if (config.dockerContainer && config.dockerScratchDir) {
    await fs.mkdir(config.dockerScratchDir, { recursive: true });
    const tempDir = await fs.mkdtemp(join(config.dockerScratchDir, "mysqlsh_script_"));
    const tempFile = join(tempDir, `script.${ext}`);
    try {
      await fs.writeFile(tempFile, script, { encoding: "utf8", mode: 0o600 });
      const mapped = mapHostPathToContainer(tempFile).replace(/\\/g, "/");
      return await execMySQLShell(["--uri", config.connectionUri, langFlag, "--file", mapped], timeout !== undefined ? { timeout } : {});
    } finally {
      await fs.rm(tempDir, { recursive: true }).catch(() => void 0);
    }
  }

  if (config.dockerContainer) {
    if (config.password && script.length <= 4000) {
      return await execMySQLShell(
        ["--uri", config.connectionUri, langFlag, "-e", script],
        timeout !== undefined ? { timeout } : {},
      );
    }
    if (config.password) {
      if (langFlag === "--js") {
        const codeWithConnect = `shell.connect(${JSON.stringify(config.connectionUri)}, os.getenv("MYSQL_PWD"));\n${script}`;
        return await execMySQLShell([langFlag, "--file", "/dev/stdin"], {
          ...(timeout !== undefined ? { timeout } : {}),
          input: codeWithConnect,
        });
      }
      throw new MySQLMcpError(
        "Large inline non-JS scripts in Docker with MYSQL_PASSWORD require MYSQLSH_DOCKER_SCRATCH_DIR.",
        "VALIDATION_ERROR",
        ErrorCategory.VALIDATION,
      );
    }
    return await execMySQLShell(["--uri", config.connectionUri, langFlag, "--file", "/dev/stdin"], {
      ...(timeout !== undefined ? { timeout } : {}),
      input: script,
    });
  }

  if (process.platform !== "win32" && !config.password) {
    return await execMySQLShell(["--uri", config.connectionUri, langFlag, "--file", "/dev/stdin"], {
      ...(timeout !== undefined ? { timeout } : {}),
      input: script,
    });
  }

  const tempFile = join(os.tmpdir(), `mysqlsh-${crypto.randomUUID()}.${ext}`);
  try {
    await fs.writeFile(tempFile, script, { encoding: "utf8", mode: 0o600 });
    return await execMySQLShell(["--uri", config.connectionUri, langFlag, "--file", tempFile], timeout !== undefined ? { timeout } : {});
  } finally {
    await fs.unlink(tempFile).catch(() => void 0);
  }
}
