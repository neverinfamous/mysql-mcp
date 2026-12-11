/**
 * MySQL Shell - Subprocess Execution & JSON Scripting Helpers
 *
 * Extracted from common.ts for modularity and function-size compliance.
 */

import { spawn, type ChildProcessByStdio } from "child_process";
import {
  parseShellJsonLine,
  stripShellPasswordPrompt,
} from "../../../../utils/type-guards.js";
import type { Readable, Writable } from "stream";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import {
  QueryError,
  TimeoutError,
  AuthorizationError,
  ConnectionError,
  ExtensionNotAvailableError,
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import {
  getShellConfig,
  cleanShellStderr,
  mapHostPathToContainer,
  serializeForJS,
  type ShellConfig,
} from "./common.js";

const MAX_SHELL_BUFFER_BYTES = 10 * 1024 * 1024;
const SIGKILL_GRACE_MS = 5000;

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

type PipedChild = ChildProcessByStdio<Writable, Readable, Readable>;

function buildSpawnCommand(
  config: ShellConfig,
  args: string[],
  hasInput: boolean,
): { cmd: string; finalArgs: string[] } {
  if (!config.dockerContainer) {
    return { cmd: config.binPath, finalArgs: args };
  }
  const cmd = process.platform === "win32" ? "wsl" : "docker";
  const execArgs = process.platform === "win32" ? ["docker", "exec"] : ["exec"];
  if (hasInput) execArgs.push("-i");
  if (config.password) execArgs.push("-e", "MYSQL_PWD");
  return {
    cmd,
    finalArgs: [...execArgs, config.dockerContainer, "mysqlsh", ...args],
  };
}

function extractSpecificDumpError(stderrClean: string): string | null {
  const errorLines = stderrClean
    .split(/\r?\n/)
    .filter((line) => /^ERROR:/i.test(line.trim()));
  if (errorLines.length === 0) return null;
  return errorLines.map((line) => line.trim().replace(/^ERROR:\s*/i, "")).join("; ");
}

function interpretShellJsonResult(
  result: ExecResult,
  stderrClean: string,
): unknown {
  const lines = result.stdout.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const parsed = parseShellJsonLine(lines[i] ?? "");
    if (parsed === null) continue;

    if (!parsed.success) {
      const errorMsg = parsed.error ?? "Unknown MySQL Shell error";
      if ((errorMsg.includes("Fatal error during dump") || errorMsg.includes("Error loading dump")) && stderrClean) {
        const specificError = extractSpecificDumpError(stderrClean);
        throw new QueryError(specificError ?? `${errorMsg}: ${stderrClean}`);
      }
      throw new QueryError(errorMsg);
    }

    if (parsed.result === undefined) {
      return {
        raw: stripShellPasswordPrompt(result.stdout.trim()),
        ...(stderrClean ? { stderr: stderrClean } : {}),
      };
    }
    return parsed.result;
  }

  if (result.exitCode !== 0) {
    throw new QueryError(
      stderrClean || result.stdout || "MySQL Shell command failed",
    );
  }
  return { raw: result.stdout };
}

function throwForShellStderr(stderrClean: string): void {
  if (!stderrClean) return;
  if (
    stderrClean.includes("Loading local data is disabled") ||
    stderrClean.includes("Unsupported 'LOAD DATA LOCAL INFILE'")
  ) {
    throw new AuthorizationError(
      "MySQL Shell operation failed: local_infile is disabled on the server or you are connected via ProxySQL. " +
        "Set updateServerSettings: true (requires SUPER), manually run: SET GLOBAL local_infile = ON, or connect directly to MySQL (ProxySQL does not support LOCAL INFILE).",
    );
  }
  if (stderrClean.includes("privilege") || stderrClean.includes("Access denied")) {
    throw new AuthorizationError(
      `MySQL Shell operation failed due to insufficient privileges: ${stderrClean}`,
    );
  }
  if (stderrClean.includes("Fatal error during dump")) {
    const specificError = extractSpecificDumpError(stderrClean);
    throw new QueryError(
      specificError ??
        "MySQL Shell dump failed: Fatal error during dump. " +
          "This may be caused by missing privileges. For dumpSchemas, try excludeEvents: true. For dumpTables, try all: false.",
    );
  }
}

function scheduleShellTimeout(
  child: PipedChild,
  timeout: number,
  fail: (err: Error) => void,
): { clearPrimary: () => void; clearAll: () => void } {
  let forceKillTimer: NodeJS.Timeout | undefined;
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    forceKillTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited
      }
    }, SIGKILL_GRACE_MS);
    forceKillTimer.unref?.();
    fail(new TimeoutError(`MySQL Shell command timed out after ${timeout}ms`));
  }, timeout);

  return {
    clearPrimary: () => {
      clearTimeout(timer);
    },
    clearAll: () => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    },
  };
}

function attachShellOutputReaders(
  child: PipedChild,
  fail: (err: Error) => void,
): { getStdout: () => string; getStderr: () => string } {
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let totalBytes = 0;

  const onChunk = (data: Buffer, target: "stdout" | "stderr"): void => {
    totalBytes += data.length;
    if (totalBytes > MAX_SHELL_BUFFER_BYTES) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures
      }
      fail(
        new MySQLMcpError(
          `MySQL Shell output exceeded ${MAX_SHELL_BUFFER_BYTES} bytes limit`,
          "BUFFER_OVERFLOW",
          ErrorCategory.INTERNAL,
        ),
      );
      return;
    }
    if (target === "stdout") stdoutChunks.push(data);
    else stderrChunks.push(data);
  };

  child.stdout.on("data", (data: Buffer) => onChunk(data, "stdout"));
  child.stderr.on("data", (data: Buffer) => onChunk(data, "stderr"));
  child.stdin?.on?.("error", () => undefined);

  return {
    getStdout: () => Buffer.concat(stdoutChunks).toString("utf8"),
    getStderr: () => Buffer.concat(stderrChunks).toString("utf8"),
  };
}

function isDockerDaemonError(code: number | null, stderr: string): boolean {
  return (
    code !== 0 &&
    (stderr.includes("failed to connect to the docker API") ||
      stderr.includes("Is the docker daemon running") ||
      stderr.includes("error during connect"))
  );
}

const SHELL_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "TZ",
  "WSLENV",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
] as const;

function buildShellExecEnv(config: ReturnType<typeof getShellConfig>): NodeJS.ProcessEnv {
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const key of SHELL_ENV_ALLOWLIST) {
    const val = process.env[key];
    if (val !== undefined) baseEnv[key] = val;
  }
  const existingWslEnv = baseEnv["WSLENV"];
  const wslEnv =
    config.dockerContainer && process.platform === "win32" && config.password
      ? existingWslEnv
        ? `${existingWslEnv}:MYSQL_PWD/u`
        : "MYSQL_PWD/u"
      : existingWslEnv;
  return {
    ...baseEnv,
    ...(config.password ? { MYSQL_PWD: config.password } : {}),
    ...(wslEnv !== undefined ? { WSLENV: wslEnv } : {}),
  };
}

/**
 * Execute MySQL Shell command as subprocess
 */
export async function execMySQLShell(
  args: string[],
  options?: {
    timeout?: number;
    cwd?: string;
    input?: string;
  },
): Promise<ExecResult> {
  const config = getShellConfig();
  const rawTimeout = options?.timeout ?? config.timeout;
  const timeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : config.timeout;
  const cwd = options?.cwd ?? config.workDir;
  // [BOUNDARY]: Pass credentials via --passwords-from-stdin or MYSQL_PWD+WSLENV to avoid argv exposure and bridge Windows->WSL2.
  const useStdinPassword =
    Boolean(config.password) && args.includes("--uri") && options?.input === undefined;
  const shellArgs = useStdinPassword ? ["--passwords-from-stdin", ...args] : args;
  const stdinInput = useStdinPassword ? `${config.password}\n` : options?.input;
  const { cmd, finalArgs } = buildSpawnCommand(config, shellArgs, stdinInput !== undefined);
  const env = buildShellExecEnv(config);

  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, finalArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let settled = false;
    let timers: { clearPrimary: () => void; clearAll: () => void } = {
      clearPrimary: () => undefined,
      clearAll: () => undefined,
    };
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      timers.clearPrimary();
      reject(err);
    };

    timers = scheduleShellTimeout(child, timeout, fail);
    const { getStdout, getStderr } = attachShellOutputReaders(child, fail);

    if (stdinInput !== undefined) {
      child.stdin.write(stdinInput);
    }
    child.stdin.end();

    child.on("close", (code, signal) => {
      timers.clearAll();
      if (settled) return;
      settled = true;
      const stderr = getStderr();
      if (isDockerDaemonError(code, stderr)) {
        reject(new ConnectionError(
          "Failed to execute MySQL Shell via Docker: Docker daemon is not running or accessible.",
          { suggestion: "Ensure Docker is running, or unset MYSQLSH_DOCKER_CONTAINER to use a local MySQL Shell installation." },
        ));
        return;
      }
      if (code === null) {
        const detail = stderr.trim();
        reject(new QueryError(`MySQL Shell process terminated by signal ${signal ?? "unknown"}${detail ? `: ${detail}` : ""}`));
        return;
      }
      resolvePromise({ stdout: getStdout(), stderr, exitCode: code });
    });

    child.on("error", (err) => {
      timers.clearAll();
      if (err.message.includes("ENOENT")) {
        fail(
          new ExtensionNotAvailableError(
            `MySQL Shell not found at '${config.binPath}'. Please install MySQL Shell or set MYSQLSH_PATH environment variable.`,
          ),
        );
      } else {
        fail(err);
      }
    });
  });
}

/** Execute wrapped shell JS against either a URI or X URI without leaving scratch files in repo. */
export async function executeWrappedShellScript(
  uri: string,
  wrappedCode: string,
  options?: { timeout?: number },
): Promise<ExecResult> {
  const config = getShellConfig();
  const args = ["--uri", uri, "--js"];

  if (config.dockerContainer && config.dockerScratchDir) {
    await fs.promises.mkdir(config.dockerScratchDir, { recursive: true });
    const tempFile = path.join(config.dockerScratchDir, `mysqlsh-${crypto.randomUUID()}.js`);
    await fs.promises.writeFile(tempFile, wrappedCode, { encoding: "utf8", mode: 0o600 });
    try {
      args.push("-f", mapHostPathToContainer(tempFile));
      return await execMySQLShell(args, options);
    } finally {
      try {
        await fs.promises.unlink(tempFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  if (config.dockerContainer) {
    // [BOUNDARY]: Stdin cannot carry both --passwords-from-stdin and script input; <= 4000 chars uses -e, larger Docker+password runs switch to -f /dev/stdin + os.getenv("MYSQL_PWD").
    if (config.password && wrappedCode.length <= 4000) {
      args.push("-e", wrappedCode);
      return await execMySQLShell(args, options);
    }
    if (config.password) {
      const codeWithConnect = `shell.connect(${serializeForJS(uri)}, os.getenv("MYSQL_PWD"));\n${wrappedCode}`;
      return await execMySQLShell(["--js", "-f", "/dev/stdin"], {
        ...options,
        input: codeWithConnect,
      });
    }
    args.push("-f", "/dev/stdin");
    return await execMySQLShell(args, { ...options, input: wrappedCode });
  }

  if (wrappedCode.length > 4000 || (process.platform !== "win32" && config.password)) {
    const tempFile = path.join(os.tmpdir(), `mysqlsh-${crypto.randomUUID()}.js`);
    await fs.promises.writeFile(tempFile, wrappedCode, { encoding: "utf8", mode: 0o600 });
    try {
      args.push("-f", tempFile);
      return await execMySQLShell(args, options);
    } finally {
      try {
        await fs.promises.unlink(tempFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  if (process.platform !== "win32") {
    args.push("-f", "/dev/stdin");
    return await execMySQLShell(args, { ...options, input: wrappedCode });
  }

  args.push("-e", wrappedCode);
  return await execMySQLShell(args, options);
}

/**
 * Execute a JavaScript expression in MySQL Shell and return JSON result
 */
export async function execShellJS(
  jsCode: string,
  options?: { timeout?: number },
): Promise<unknown> {
  const config = getShellConfig();
  const wrappedCode = [
    "var __result__;",
    "try {",
    "  __result__ = (function() {",
    jsCode,
    "  })();",
    "  print(JSON.stringify({ success: true, result: __result__ }));",
    "} catch (e) {",
    "  print(JSON.stringify({ success: false, error: e.message }));",
    "}",
  ].join("\n");

  const result = await executeWrappedShellScript(config.connectionUri, wrappedCode, options);
  const stderrClean = cleanShellStderr(result.stderr);
  throwForShellStderr(stderrClean);
  return interpretShellJsonResult(result, stderrClean);
}
