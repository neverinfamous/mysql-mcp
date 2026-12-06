/**
 * Shared E2E test helpers for mysql-mcp payload contract tests.
 *
 * Provides createClient / callToolAndParse / expectSuccess utilities
 * using StreamableHTTPClientTransport on `/mcp`, plus startServer /
 * stopServer for isolated server instances with custom CLI flags.
 */

import { type ChildProcess, execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const execFileAsync = promisify(execFile);
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const BASE_URL = "http://127.0.0.1:3103";
export const SSE_CONNECT_TIMEOUT_MS = 3000;
export const HEALTH_QUERY = "SELECT 1";

export const TIMEOUTS = {
  SHORT: 3000,
  DEFAULT: 60000,
  LONG: 120_000,
};

export const SEED_TABLES = {
  BASIC_TYPES: "_e2e_basic_types",
  DATE_TYPES: "_e2e_date_types",
  JSON_TYPES: "_e2e_json_types",
  UUID_TYPES: "_e2e_uuid_types",
};

export const SCOPE_ERROR_MSG = "insufficient scope";
export const BACKUP_DISABLED_PATTERN = /not enabled|not available/i;

export const TEST_DB_NAME = "testdb";

/** MCP protocol versions */
export const MCP_PROTOCOL_STREAMABLE = "2025-03-26";
export const MCP_PROTOCOL_LEGACY = "2024-11-05";

/** Common headers for raw MCP HTTP requests */
export const MCP_JSON_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
} as const;

export function getDefaultMysqlUrl(): string {
  return process.env.MYSQL_TEST_URL || process.env.MYSQL_URL || 'mysql://root:root@127.0.0.1:6446/testdb';
}

/**
 * Generate a unique temp file path for an audit log.
 * Exported so individual spec files don't need to duplicate this helper.
 */
export function auditLogPath(prefix: string, suffix: string): string {
  return join(tmpdir(), `mysql-${prefix}-e2e-${suffix}-${Date.now()}.jsonl`);
}

// ─── Client creation ────────────────────────────────────────────────────────

/**
 * Create a connected MCP client via Streamable HTTP transport (`/mcp`).
 *
 * @param baseURL - Server base URL. Defaults to `http://127.0.0.1:3103`.
 */
export async function createClient(baseURL?: string): Promise<Client> {
  const url = new URL(`${baseURL ?? BASE_URL}/mcp`);
  const maxRetries = 3;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const transport = new StreamableHTTPClientTransport(url);
      const client = new Client(
        { name: "payload-test-client", version: "1.0.0" },
        { capabilities: {} },
      );
      await client.connect(transport);
      return client;
    } catch {
      if (attempt === maxRetries - 1)
        throw new Error(
          `Failed to connect to ${url.toString()} after ${maxRetries} attempts`,
        );
      await delay(500);
    }
  }

  throw new Error("Unreachable");
}

// ─── Tool call helpers ──────────────────────────────────────────────────────

import { z } from "zod";

export const McpPayloadSchema = z.object({
  success: z.boolean().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
}).loose();

export type McpPayload = z.infer<typeof McpPayloadSchema>;

/**
 * Call a tool and return the parsed JSON payload.
 */
export async function callToolAndParse(
  client: Client,
  toolName: string,
  args: Record<string, unknown> = {},
  timeoutMs: number = TIMEOUTS.LONG
): Promise<McpPayload> {
  const response = await client.callTool(
    { name: toolName, arguments: args },
    { timeout: timeoutMs }
  );

  expect(Array.isArray(response.content)).toBe(true);
  const content = response.content as Array<{ type: string; text?: string }>;
  expect(content.length).toBeGreaterThan(0);

  const first = content[0];
  if (!first) {
    throw new Error("Expected at least one content item in tool response");
  }
  expect(first.type).toBe("text");
  if (typeof first.text !== "string") {
    throw new Error("Expected text content in first tool response item");
  }

  try {
    const raw: unknown = JSON.parse(first.text);
    return McpPayloadSchema.parse(raw);
  } catch (err: unknown) {
    throw new Error(
      `Failed to parse tool response as JSON. Response text was:\n${first.text}\n\nOriginal error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function skipIfSuperReadOnly(client: Client): Promise<void> {
  let isReadOnly = false;
  try {
    const response = await client.callTool({ name: "mysql_read_query", arguments: { query: "SELECT @@global.super_read_only as ro;" } });
    if (response.content.some(c => c.type === 'text' && c.text?.includes('"ro": 1'))) {
      isReadOnly = true;
    }
  } catch (e) {
    // ignore MCP connection errors
  }
  
  if (isReadOnly) {
    test.skip(true, 'Skipped because Router is in super_read_only mode');
  }
}

/**
 * Call a tool and return the raw MCP response (without parsing).
 * Useful for inspecting isError, checking raw text, or handling non-JSON.
 */
export async function callToolRaw(
  client: Client,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs: number = TIMEOUTS.LONG
): Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}> {
  const response = await client.callTool(
    { name: toolName, arguments: args },
    { timeout: timeoutMs }
  );
  return response as {
    content: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
}

// ─── Assertion helpers ──────────────────────────────────────────────────────

/**
 * Assert payload.success is truthy, with a descriptive error message on failure.
 */
export function expectSuccess(payload: Record<string, unknown>): void {
  const msg = !payload.success
    ? `Tool error: ${JSON.stringify(payload, null, 2)}`
    : "";
  expect(payload.success, msg).toBe(true);
}

/**
 * Assert that a payload IS a structured handler error.
 * Checks for `{ success: false, error: "..." }` shape.
 */
export function expectHandlerError(
  payload: Record<string, unknown>,
  expectedMessage?: string | RegExp,
): void {
  expect(
    payload.success,
    `Expected handler error, got: ${JSON.stringify(payload)}`,
  ).toBe(false);
  expect(
    typeof payload.error,
    `Missing error string in: ${JSON.stringify(payload)}`,
  ).toBe("string");

  const errorText = typeof payload.error === "string" ? payload.error : "";
  if (expectedMessage instanceof RegExp) {
    expect(errorText).toMatch(expectedMessage);
  } else if (typeof expectedMessage === "string") {
    expect(errorText.toLowerCase()).toContain(expectedMessage.toLowerCase());
  }
}

// ─── Server process management ──────────────────────────────────────────────

const serverProcesses = new Map<number, ChildProcess>();

function killProcessTreeSync(proc: ChildProcess): void {
  if (proc.exitCode !== null) return;
  if (process.platform === "win32" && proc.pid !== undefined) {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // Process may have already exited
    }
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process may have already exited
  }
}

process.once("exit", () => {
  for (const proc of serverProcesses.values()) {
    killProcessTreeSync(proc);
  }
  serverProcesses.clear();
});

/**
 * Start a mysql-mcp server on a custom port.
 *
 * Spawns `node dist/cli.js` with HTTP transport and waits
 * for the /health endpoint to respond.
 *
 * @param port - Port to run the server on.
 * @param extraArgs - Additional CLI arguments (e.g., `--audit-log`).
 * @param label - Debug label for error messages.
 * @param extraEnv - Additional environment variables to merge (e.g., `{ MCP_RATE_LIMIT_MAX: "5" }`).
 */
export async function startServer(
  port: number,
  extraArgs: string[] = [],
  label = "test",
  extraEnv: Record<string, string> = {},
): Promise<void> {
  if (serverProcesses.has(port)) {
    stopServer(port);
  }

  const hasMysql = extraArgs.includes("--mysql");
  const proc = spawn(
    "node",
    [
      "dist/cli.js",
      "--server-host",
      "127.0.0.1",
      "--transport",
      "http",
      "--port",
      String(port),
      ...(!hasMysql ? ["--mysql", getDefaultMysqlUrl()] : []),
      ...extraArgs,
    ],
    {
      cwd: process.cwd(),
      stdio: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        MCP_RATE_LIMIT_MAX: "10000",
        ALLOWED_IO_ROOTS: `C:/temp,C:/tmp,/tmp,${tmpdir()}`,
        ...extraEnv,
      },
    },
  );

  let stderrLog = "";
  proc.stderr?.on("data", (data) => {
    const chunk = String(data);
    stderrLog += chunk;
    console.error(`[${label}:${port}] STDERR: ${chunk}`);
  });
  proc.stdout?.on("data", (data) => {
    console.log(`[${label}:${port}] STDOUT: ${String(data)}`);
  });

  serverProcesses.set(port, proc);

  // Wait for server readiness
  const pollIntervalMs = 100;
  const maxAttempts = 600;
  for (let i = 0; i < maxAttempts; i++) {
    if (proc.exitCode !== null) {
      serverProcesses.delete(port);
      throw new Error(
        `[${label}] Server on port ${port} exited prematurely with code ${proc.exitCode}: ${stderrLog.trim()}`,
      );
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) return;
    } catch {
      // Not ready yet
    }
    await delay(pollIntervalMs);
  }

  stopServer(port);
  throw new Error(
    `[${label}] Server on port ${port} did not start within ${maxAttempts * pollIntervalMs}ms`,
  );
}

async function killProcessTreeAsync(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  if (process.platform === "win32" && proc.pid !== undefined) {
    try {
      await execFileAsync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 5_000,
      });
    } catch {
      // Process may have already exited
    }
    return;
  }
  try {
    proc.kill("SIGKILL");
  } catch {
    // Process may have already exited
  }
}

/**
 * Stop a server started by `startServer()`.
 */
export function stopServer(port: number): void {
  const proc = serverProcesses.get(port);
  if (proc) {
    serverProcesses.delete(port);
    killProcessTreeSync(proc);
  }
}

/**
 * Stop multiple servers started by `startServer()` concurrently.
 */
export async function stopServers(ports: number[]): Promise<void> {
  const procs: ChildProcess[] = [];
  for (const port of ports) {
    const proc = serverProcesses.get(port);
    if (proc) {
      serverProcesses.delete(port);
      procs.push(proc);
    }
  }
  if (procs.length > 0) {
    await Promise.allSettled(procs.map((proc) => killProcessTreeAsync(proc)));
  }
}

/**
 * Clean up all files generated by the audit logger and SystemDb.
 */
export async function cleanupAuditFiles(logPath: string): Promise<void> {
  const sqlitePath = logPath.replace(/\.jsonl$/, "") + ".sqlite";
  
  const files = [
    logPath,
    sqlitePath,
    `${sqlitePath}-shm`,
    `${sqlitePath}-wal`,
    // Rotation files
    ...Array.from({length: 10}, (_, i) => `${logPath}.${i+1}`)
  ];

  await Promise.allSettled(files.map((file) => rm(file, { force: true })));
}

