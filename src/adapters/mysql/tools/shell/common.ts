/**
 * MySQL Shell - Shared Configuration and Utilities
 *
 * Configuration helpers and subprocess execution utilities shared by all shell tools.
 */

import { relative, resolve } from "path";
import * as path from "path";
import { fileURLToPath } from "url";
import * as fs from "fs";
import { ValidationError } from "../../../../types/index.js";

// Configuration

export const ANSI_ESCAPE_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gi");

let cachedWorkspaceRoot: string | null = null;

export function getWorkspaceRoot(): string {
  if (cachedWorkspaceRoot !== null) return cachedWorkspaceRoot;
  let dir = fileURLToPath(import.meta.url);
  while (true) {
    if (
      fs.existsSync(path.join(dir, "package.json")) &&
      fs.existsSync(path.join(dir, "tsconfig.json"))
    ) {
      cachedWorkspaceRoot = dir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  cachedWorkspaceRoot = process.cwd();
  return cachedWorkspaceRoot;
}

export interface ShellConfig {
  dockerContainer?: string;
  dockerScratchDir?: string;
  binPath: string;
  connectionUri: string;
  xConnectionUri: string;
  password: string;
  timeout: number;
  workDir: string;
}

function parseShellTimeout(raw: string | undefined): number {
  if (!raw) return 300000;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return 300000;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 300000;
}

const DEFAULT_XPORT_BY_PORT: Record<string, string> = {
  "3307": "33061",
  "3308": "33062",
  "3309": "33063",
  "6446": "6448",
};

/**
 * Get MySQL Shell configuration from environment variables
 */
export function getShellConfig(): ShellConfig {
  const host = process.env["MYSQLSH_HOST"] ?? process.env["MYSQL_HOST"] ?? "localhost";
  const port = process.env["MYSQLSH_PORT"] ?? process.env["MYSQL_PORT"] ?? "3306";
  const xPort =
    process.env["MYSQLSH_XPORT"] ??
    process.env["MYSQL_XPORT"] ??
    DEFAULT_XPORT_BY_PORT[port] ??
    "33060";
  const user = process.env["MYSQL_USER"] ?? "root";
  const password = process.env["MYSQL_PASSWORD"] ?? "";
  const database = process.env["MYSQL_DATABASE"] ?? "";

  // Password is supplied via --passwords-from-stdin / MYSQL_PWD env (forwarded via WSLENV on WSL), never CLI URI argv
  const connectionUri = `mysql://${user}@${host}:${port}/${database}?local-infile=1`;
  const xConnectionUri = `mysqlx://${user}@${host}:${xPort}/${database}`;

  const dockerContainer = process.env["MYSQLSH_DOCKER_CONTAINER"]?.trim();
  const dockerScratchDir = process.env["MYSQLSH_SCRATCH_DIR"]?.trim();
  const binPath = process.env["MYSQLSH_PATH"]?.trim();

  return {
    ...(dockerContainer !== undefined && dockerContainer.length > 0 ? { dockerContainer } : {}),
    ...(dockerScratchDir !== undefined && dockerScratchDir.length > 0 ? { dockerScratchDir } : {}),
    binPath: binPath !== undefined && binPath.length > 0 ? binPath : "mysqlsh",
    connectionUri,
    xConnectionUri,
    password,
    timeout: parseShellTimeout(process.env["MYSQLSH_TIMEOUT"]),
    workDir: process.env["MYSQLSH_WORK_DIR"]?.trim() || process.cwd(),
  };
}

function isSubpath(parentDir: string, targetPath: string): boolean {
  const rel = relative(resolve(parentDir), resolve(targetPath));
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Strip ANSI escape sequences and noisy mysqlsh warnings from stderr. */
export function cleanShellStderr(stderr: string): string {
  return stderr
    .replace(ANSI_ESCAPE_REGEX, "")
    .replace(/Cannot set LC_ALL to locale[^\n]*\n?/gi, "")
    .replace(/WARNING: Using a password on the command line interface can be insecure\.\s*/gi, "")
    .trim();
}

/**
 * Map a host path to its corresponding path inside the Docker container
 * based on volume mounts.
 */
export function mapHostPathToContainer(hostPath: string): string {
  const config = getShellConfig();
  if (!config.dockerContainer) return hostPath;

  const absoluteHostPath = resolve(hostPath);
  const workspaceRoot = getWorkspaceRoot();
  if (isSubpath(workspaceRoot, absoluteHostPath)) {
    const rel = relative(workspaceRoot, absoluteHostPath).replace(/\\/g, "/");
    return `/workspace/mysql-mcp/${rel}`;
  }

  if (config.dockerScratchDir && isSubpath(config.dockerScratchDir, absoluteHostPath)) {
    const rel = relative(config.dockerScratchDir, absoluteHostPath).replace(/\\/g, "/");
    return `/workspace/scratch/${rel}`;
  }

  throw new ValidationError(
    `Path ${absoluteHostPath} is outside the mapped Docker volumes. Please use a path within the workspace or configured MYSQLSH_SCRATCH_DIR.`,
    undefined,
    { suggestion: "When running mysqlsh via Docker, paths must live inside the workspace root or MYSQLSH_SCRATCH_DIR." },
  );
}

/**
 * Safely serialize any JSON value for embedding inside JavaScript source code,
 * escaping HTML-significant angle brackets and JS line separators (U+2028/U+2029).
 */
export function serializeForJS(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Escape a string for safe embedding in double-quoted JavaScript string literals.
 */
export function escapeForJS(str: string): string {
  return serializeForJS(str).slice(1, -1);
}

// Subprocess Execution Re-exports (extracted to ./exec.ts)

export {
  type ExecResult,
  execMySQLShell,
  executeWrappedShellScript,
  execShellJS,
} from "./exec.js";
