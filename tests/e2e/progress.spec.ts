/**
 * E2E Tests: MCP Progress Notifications & Chunk Streaming
 *
 * Migrated from scripts/test-progress.mjs.
 * Uses StdioClientTransport so ProgressReporter emits notifications/progress
 * directly over the connected stdio server transport when tools are invoked
 * with an onprogress callback.
 */

import { test, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { randomUUID } from "node:crypto";
import { getDefaultMysqlUrl, skipIfSuperReadOnly } from "./helpers.js";

test.describe.configure({ mode: "serial" });

interface ProgressUpdate {
  progress: number;
  total?: number;
  message?: string;
}

test.describe("E2E MCP Progress Notifications", () => {
  const tableName = `_e2e_prog_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  let client: Client;
  let skippedReadOnly = false;

  test.beforeAll(async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        "dist/cli.js",
        "--mysql",
        getDefaultMysqlUrl(),
        "--log-level",
        "error",
        "--tool-filter",
        "optimization,admin,backup,core,codemode,performance",
      ],
      env: {
        ...process.env,
        ALLOWED_IO_ROOTS: process.cwd(),
      },
    });
    client = new Client(
      { name: "playwright-progress-test", version: "1.0.0" },
      { capabilities: {} },
    );
    await client.connect(transport);

    const roRes = await client
      .callTool({
        name: "mysql_read_query",
        arguments: { query: "SELECT @@global.super_read_only as ro;" },
      })
      .catch(() => undefined);
    if (
      roRes?.content.some(
        (c) => c.type === "text" && c.text?.includes('"ro": 1'),
      )
    ) {
      skippedReadOnly = true;
      return;
    }

    await client.callTool({
      name: "mysql_write_query",
      arguments: {
        query: `CREATE TABLE IF NOT EXISTS ${tableName} (id INT PRIMARY KEY AUTO_INCREMENT, val VARCHAR(50))`,
      },
    });
    await client.callTool({
      name: "mysql_write_query",
      arguments: { query: `TRUNCATE TABLE ${tableName}` },
    });

    const values = Array.from({ length: 20 }, (_, i) => `('val ${i + 1}')`).join(", ");
    await client.callTool({
      name: "mysql_write_query",
      arguments: { query: `INSERT INTO ${tableName} (val) VALUES ${values}` },
    });
  });

  test.afterAll(async () => {
    if (!skippedReadOnly) {
      await client
        .callTool({
          name: "mysql_write_query",
          arguments: { query: `DROP TABLE IF EXISTS ${tableName}` },
        })
        .catch(() => {});
    }
    await client.close();
  });

  async function expectToolProgress(
    toolName: string,
    args: Record<string, unknown>,
    minEvents: number,
  ): Promise<void> {
    await skipIfSuperReadOnly(client);
    const events: ProgressUpdate[] = [];
    const result = await client.callTool(
      { name: toolName, arguments: args },
      {
        onprogress: (progress) => {
          events.push({
            progress: progress.progress,
            total: progress.total,
            message: progress.message,
          });
        },
      },
    );
    expect(result.isError).not.toBe(true);
    expect(events.length).toBeGreaterThanOrEqual(minEvents);
  }

  test("mysql_optimize_table emits progress notifications", async () => {
    await expectToolProgress("mysql_optimize_table", { tables: [tableName] }, 2);
  });

  test("mysql_analyze_table emits progress notifications", async () => {
    await expectToolProgress(
      "mysql_analyze_table",
      { tables: [tableName, tableName] },
      2,
    );
  });

  test("mysql_check_table emits progress notifications", async () => {
    await expectToolProgress(
      "mysql_check_table",
      { tables: [tableName] },
      2,
    );
  });

  test("mysql_export_table emits progress notifications", async () => {
    await expectToolProgress("mysql_export_table", { tableName }, 1);
  });

  test("mysql_read_query streaming emits chunk progress notifications", async () => {
    await expectToolProgress(
      "mysql_read_query",
      {
        query: `SELECT * FROM ${tableName}`,
        stream: true,
        chunkSize: 5,
      },
      4,
    );
  });

  test("mysql_execute_code emits mysql.reportProgress notifications", async () => {
    const code = `
      if (typeof mysql.reportProgress === 'function') {
        for (let i = 1; i <= 5; i++) {
          await mysql.reportProgress(i, 5, "Step " + i);
        }
        return "Success";
      }
      throw new Error("Missing reportProgress in Code Mode sandbox");
    `;
    await expectToolProgress("mysql_execute_code", { code }, 5);
  });

  test("mysql_index_recommendation emits progress notifications", async () => {
    await expectToolProgress(
      "mysql_index_recommendation",
      {
        table: tableName,
        queries: [
          `SELECT * FROM ${tableName} WHERE id = 1`,
          `SELECT * FROM ${tableName} WHERE val = 'a'`,
        ],
      },
      2,
    );
  });
});
