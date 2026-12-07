/**
 * E2E Tests: Audit Log
 *
 * Spawns servers with --audit-log enabled and verifies:
 * 1. Read-scoped tool calls (monitoring group) are NOT logged
 * 2. Write-scoped tool calls produce JSONL audit entries on disk
 * 3. mysql://audit resource returns recent entries
 * 4. --audit-redact omits tool arguments from entries
 * 5. --audit-reads logs read-scoped tools with compact entries
 * 6. Audit entries include tokenEstimate > 0
 * 7. mysql://audit resource includes summary block
 * 8. Audit log correctly ignores corrupted entries
 *
 * NOTE: The audit interceptor only logs tools whose group maps to
 * "write" or "admin" scope (see auth/scopes.ts). The "core" group
 * (which includes mysql_write_query) maps to "read" scope, so we use
 * transaction tools (write scope) to generate audit entries.
 */

import { readFile, appendFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { test, expect } from "@playwright/test";
import {
  startServer,
  stopServers,
  createClient,
  callToolRaw,
  callToolAndParse,
  cleanupAuditFiles,
  auditLogPath,
  TIMEOUTS,
} from "./helpers.js";
import type { Client } from "@modelcontextprotocol/client";

test.describe.configure({ mode: "serial", timeout: TIMEOUTS.LONG });

const AUDIT_PORT_BASE = 3150;

/** Tool filter that includes core+transactions (write-scope) and monitoring (read-scope) */
const AUDIT_FILTER = "core,transactions,monitoring";

/**
 * Return current line count of an audit log file (0 if it does not exist).
 */
async function getAuditLineCount(path: string): Promise<number> {
  try {
    const content = await readFile(path, "utf-8");
    return content.trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/**
 * Retry reading the audit log file until at least one new entry appears
 * after `prevCount` (optionally matching `expectedTool`).
 */
async function readAuditLogWithRetry(
  path: string,
  prevCount = 0,
  expectedTool?: string,
  maxAttempts = 50,
  intervalMs = 100,
): Promise<Array<Record<string, unknown>>> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const content = await readFile(path, "utf-8");
      const lines = content.trim().split("\n").filter(Boolean);
      if (lines.length > prevCount) {
        const parsed = lines.map(
          (line) => JSON.parse(line) as Record<string, unknown>,
        );
        if (
          expectedTool === undefined ||
          parsed.slice(prevCount).some((e) => e.tool === expectedTool)
        ) {
          return parsed;
        }
      }
    } catch {
      // File doesn't exist yet — keep trying
    }
    await delay(intervalMs);
  }
  throw new Error(
    `Audit log file ${path} had no new matching entry after ${maxAttempts * intervalMs}ms`,
  );
}

/**
 * Poll raw file content until a predicate holds.
 */
async function waitForRawLogMatch(
  path: string,
  predicate: (content: string) => boolean,
  maxAttempts = 50,
  intervalMs = 100,
): Promise<string> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const content = await readFile(path, "utf-8");
      if (predicate(content)) {
        return content;
      }
    } catch {
      // Keep polling
    }
    await delay(intervalMs);
  }
  throw new Error(
    `Audit log file ${path} did not satisfy predicate after ${maxAttempts * intervalMs}ms`,
  );
}

test.describe("Audit Log", () => {
  const SHARED_PORT = AUDIT_PORT_BASE;
  const REDACT_PORT = AUDIT_PORT_BASE + 1;
  const READS_PORT = AUDIT_PORT_BASE + 2;
  const CORRUPTED_PORT = AUDIT_PORT_BASE + 3;

  const sharedLogPath = auditLogPath("audit", "shared");
  const redactLogPath = auditLogPath("audit", "redact");
  const readsLogPath = auditLogPath("audit", "reads");
  const corruptedLogPath = auditLogPath("audit", "corrupted");

  test.beforeAll(async () => {
    await Promise.all([
      cleanupAuditFiles(sharedLogPath),
      cleanupAuditFiles(redactLogPath),
      cleanupAuditFiles(readsLogPath),
      cleanupAuditFiles(corruptedLogPath),
    ]);

    // Pre-populate corrupted + valid JSON lines before server starts
    await appendFile(
      corruptedLogPath,
      '{"tool":"mysql_transaction_begin","category":"wri\n',
    );
    await appendFile(
      corruptedLogPath,
      '{"tool":"mysql_transaction_rollback","category":"write","success":true,"timestamp":"2023-10-10T10:00:00.000Z","durationMs":0,"args":{}}\n',
    );

    await Promise.all([
      startServer(
        SHARED_PORT,
        ["--audit-log", sharedLogPath, "--tool-filter", AUDIT_FILTER],
        "audit-shared",
      ),
      startServer(
        REDACT_PORT,
        ["--audit-log", redactLogPath, "--audit-redact", "--tool-filter", AUDIT_FILTER],
        "audit-redact",
      ),
      startServer(
        READS_PORT,
        ["--audit-log", readsLogPath, "--audit-reads", "--tool-filter", AUDIT_FILTER],
        "audit-reads",
      ),
      startServer(
        CORRUPTED_PORT,
        ["--audit-log", corruptedLogPath, "--tool-filter", AUDIT_FILTER],
        "audit-corrupted",
      ),
    ]);
  });

  test.afterAll(async () => {
    await stopServers([SHARED_PORT, REDACT_PORT, READS_PORT, CORRUPTED_PORT]);
    await Promise.all([
      cleanupAuditFiles(sharedLogPath),
      cleanupAuditFiles(redactLogPath),
      cleanupAuditFiles(readsLogPath),
      cleanupAuditFiles(corruptedLogPath),
    ]);
  });

  // Must run first against SHARED_PORT before any write-scope tools run
  test("read-scoped tool calls are NOT logged", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${SHARED_PORT}`);

      // Execute only read-scope tools (monitoring group = read scope)
      await callToolRaw(client, "mysql_show_status", {});
      await callToolRaw(client, "mysql_pool_stats", {});

      // Wait generously — longer than the flush interval
      await delay(1200);

      // Audit log file should not exist (no write/admin scoped tools invoked)
      let fileExists = false;
      try {
        await readFile(sharedLogPath, "utf-8");
        fileExists = true;
      } catch {
        // Expected — file should not exist
      }
      expect(fileExists).toBe(false);
    } finally {
      if (client) await client.close();
    }
  });

  test("write-scoped tool calls produce audit entries", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${SHARED_PORT}`);
      const prevCount = await getAuditLineCount(sharedLogPath);

      // Begin a transaction (write scope) — should be logged
      await callToolRaw(client, "mysql_transaction_begin", {});

      const entries = await readAuditLogWithRetry(
        sharedLogPath,
        prevCount,
        "mysql_transaction_begin",
      );
      expect(entries.length).toBeGreaterThanOrEqual(prevCount + 1);

      const entry = entries
        .slice(prevCount)
        .find((e) => e.tool === "mysql_transaction_begin")!;
      expect(entry.tool).toBe("mysql_transaction_begin");
      expect(entry.category).toBe("write");
      expect(entry.success).toBe(true);
      expect(typeof entry.timestamp).toBe("string");
      expect(typeof entry.durationMs).toBe("number");
      expect(entry.args).toBeDefined();

      // Rollback the transaction to clean up and wait for flush before next test
      const afterBeginCount = await getAuditLineCount(sharedLogPath);
      const beginParsed = await callToolAndParse(
        client,
        "mysql_transaction_begin",
        {},
      );
      if (beginParsed.transactionId) {
        await callToolRaw(client, "mysql_transaction_rollback", {
          transactionId: beginParsed.transactionId,
        });
        await readAuditLogWithRetry(
          sharedLogPath,
          afterBeginCount,
          "mysql_transaction_rollback",
        );
      }
    } finally {
      if (client) await client.close();
    }
  });

  test("mysql://audit resource returns recent entries", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${SHARED_PORT}`);
      const prevCount = await getAuditLineCount(sharedLogPath);

      // Create an audit entry via a write-scope tool
      await callToolRaw(client, "mysql_transaction_begin", {});

      // Wait for the server's async buffer to flush to disk
      await readAuditLogWithRetry(
        sharedLogPath,
        prevCount,
        "mysql_transaction_begin",
      );

      // Read the audit resource — returns { summary: {...}, recent: [...] }
      const resource = await client.readResource({ uri: "mysql://audit" });
      expect(resource.contents).toBeDefined();
      expect(resource.contents.length).toBeGreaterThan(0);

      const text = (resource.contents[0] as { text: string }).text;
      const body = JSON.parse(text) as {
        summary: Record<string, unknown>;
        recent: Array<Record<string, unknown>>;
      };
      expect(body.recent.length).toBeGreaterThanOrEqual(1);
      expect(body.summary.entries).toBeGreaterThanOrEqual(1);
      expect(body.recent[body.recent.length - 1]!.tool).toBe(
        "mysql_transaction_begin",
      );
    } finally {
      if (client) await client.close();
    }
  });

  test("--audit-redact omits tool arguments from entries", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${REDACT_PORT}`);

      // Begin a transaction (write scope) with redact enabled
      await callToolRaw(client, "mysql_transaction_begin", {});

      const entries = await readAuditLogWithRetry(redactLogPath);
      expect(entries.length).toBeGreaterThanOrEqual(1);

      const entry = entries[entries.length - 1]!;
      expect(entry.tool).toBe("mysql_transaction_begin");
      expect(entry.success).toBe(true);
      // Args should be redacted (undefined / not present)
      expect(entry.args).toBeUndefined();
    } finally {
      if (client) await client.close();
    }
  });

  test("--audit-reads logs read-scoped tools with compact entries", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${READS_PORT}`);

      // Execute a read-scope tool (monitoring group = read scope)
      await callToolRaw(client, "mysql_show_status", {});

      const entries = await readAuditLogWithRetry(readsLogPath);
      expect(entries.length).toBeGreaterThanOrEqual(1);

      // Find the read entry
      const readEntry = entries.find((e) => e.tool === "mysql_show_status");
      expect(readEntry).toBeDefined();
      expect(readEntry!.category).toBe("read");
      expect(readEntry!.success).toBe(true);

      // Compact format: no args, user, scopes
      expect(readEntry!.args).toBeUndefined();
      expect(readEntry!.user).toBeUndefined();
      expect(readEntry!.scopes).toBeUndefined();
    } finally {
      if (client) await client.close();
    }
  });

  test("audit entries include tokenEstimate > 0", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${SHARED_PORT}`);
      const prevCount = await getAuditLineCount(sharedLogPath);

      // Begin a transaction (write scope) — should be logged with tokenEstimate
      await callToolRaw(client, "mysql_transaction_begin", {});

      const entries = await readAuditLogWithRetry(
        sharedLogPath,
        prevCount,
        "mysql_transaction_begin",
      );
      expect(entries.length).toBeGreaterThanOrEqual(prevCount + 1);

      const entry = entries
        .slice(prevCount)
        .find((e) => e.tool === "mysql_transaction_begin")!;
      expect(entry.tool).toBe("mysql_transaction_begin");
      expect(typeof entry.tokenEstimate).toBe("number");
      expect(entry.tokenEstimate as number).toBeGreaterThan(0);
    } finally {
      if (client) await client.close();
    }
  });

  test("mysql://audit resource includes summary block", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${SHARED_PORT}`);
      const prevCount = await getAuditLineCount(sharedLogPath);

      // Create an audit entry via a write-scope tool
      await callToolRaw(client, "mysql_transaction_begin", {});

      // Wait for the server's async buffer to flush to disk
      await readAuditLogWithRetry(
        sharedLogPath,
        prevCount,
        "mysql_transaction_begin",
      );

      // Read the audit resource
      const resource = await client.readResource({ uri: "mysql://audit" });
      expect(resource.contents).toBeDefined();
      expect(resource.contents.length).toBeGreaterThan(0);

      const text = (resource.contents[0] as { text: string }).text;
      const body = JSON.parse(text) as {
        summary: {
          entries: number;
          errors: number;
          tokenEstimate: number;
          topTools: Array<{ name: string; count: number }>;
        };
        recent: Array<Record<string, unknown>>;
      };

      // Verify summary block structure
      expect(body.summary).toBeDefined();
      expect(typeof body.summary.entries).toBe("number");
      expect(body.summary.entries).toBeGreaterThanOrEqual(1);
      expect(typeof body.summary.tokenEstimate).toBe("number");
      expect(body.summary.tokenEstimate).toBeGreaterThan(0);
      expect(typeof body.summary.errors).toBe("number");
      expect(Array.isArray(body.summary.topTools)).toBe(true);
      expect(body.summary.topTools.length).toBeGreaterThanOrEqual(1);

      // Verify top tools structure
      const topTool = body.summary.topTools[0]!;
      expect(topTool.name).toBe("mysql_transaction_begin");
      expect(topTool.count).toBeGreaterThanOrEqual(1);
    } finally {
      if (client) await client.close();
    }
  });

  test("audit log correctly ignores and recovers from corrupted entries", async () => {
    let client: Client | undefined;
    try {
      client = await createClient(`http://127.0.0.1:${CORRUPTED_PORT}`);

      // Perform a new write
      await callToolRaw(client, "mysql_transaction_begin", {});

      // Poll until the newly flushed valid line lands on disk
      const rawFile = await waitForRawLogMatch(corruptedLogPath, (content) =>
        content
          .split("\n")
          .some(
            (line) =>
              line.includes("mysql_transaction_begin") &&
              line.includes('"success":true'),
          ),
      );

      // Read via resource which is evaluated natively by AuditLogger (now powered by SystemDb)
      const resource = await client.readResource({ uri: "mysql://audit" });
      const text = (resource.contents[0] as { text: string }).text;
      const body = JSON.parse(text) as {
        recent: Array<Record<string, unknown>>;
        summary: Record<string, unknown>;
      };

      // Since SystemDb is used for reads, it will only contain the new entry made after startup
      // The manually appended text file entries are ignored by the SQLite read path
      const toolsRead = body.recent.map((e) => e.tool);
      expect(toolsRead).toContain("mysql_transaction_begin");
      expect(toolsRead).not.toContain("mysql_transaction_rollback");

      // Verify the raw text file still gracefully accepted the new append despite previous corruption
      expect(rawFile).toContain('category":"wri'); // The corrupted line
      expect(rawFile).toContain("mysql_transaction_rollback"); // The manual valid line
      expect(rawFile).toContain("mysql_transaction_begin"); // The new valid line
    } finally {
      if (client) await client.close();
    }
  });
});
