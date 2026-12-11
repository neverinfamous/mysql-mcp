import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { createExecuteCodeTool, cleanupCodeMode } from "../adapters/mysql/tools/codemode/index.js";
import { closeProxyPools } from "../adapters/mysql/tools/proxysql/utils.js";
import { destroyRouterAgents } from "../adapters/mysql/tools/router/utils.js";
import { rotateAuditFilesNoFollow } from "../audit/logger-io.js";
import { AuditLogger } from "../audit/logger.js";
import { mapRowToAuditEntry } from "../audit/logger-db.js";
import { parseJsonlFile } from "../observability/metrics/historical/jsonl-loader.js";
import { loadConfigFile } from "../cli/args/load-config-file.js";
import { partitionClause, whereClause } from "../adapters/mysql/tools/stats/window/helpers.js";
import { createMigrationInitTool, createMigrationApplyTool } from "../adapters/mysql/tools/migration/migration.js";
import { createMigrationRollbackTool } from "../adapters/mysql/tools/migration/rollback.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { RequestContext, ToolDefinition } from "../types/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  cleanupCodeMode();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Code Quality Audit Pass 148 Regressions", () => {
  it("M1: wrapTxMethod keeps txId tracked when commit fails validation so cleanup rolls it back", async () => {
    const rollbackTransaction = vi.fn().mockResolvedValue(undefined);
    const activeIds = new Set<string>(["tx-fail-commit"]);
    const mockTools: ToolDefinition[] = [
      {
        name: "mysql_transaction_begin",
        group: "transactions",
        title: "Begin",
        description: "Begin",
        inputSchema: z.object({}).strict(),
        requiredScopes: ["write"],
        annotations: {},
        handler: vi.fn().mockResolvedValue({ success: true, data: { transactionId: "tx-fail-commit" } }),
      },
      {
        name: "mysql_transaction_commit",
        group: "transactions",
        title: "Commit",
        description: "Commit",
        inputSchema: z.object({ transactionId: z.string() }).strict(),
        requiredScopes: ["write"],
        annotations: {},
        handler: vi.fn().mockResolvedValue({ success: true }),
      },
    ];
    const adapter = {
      type: "mysql",
      getToolDefinitions: () => mockTools,
      getExcludedTools: () => new Set<string>(),
      createContext: () => ({ timestamp: new Date(), requestId: "req-m1" }),
      getAuditInterceptor: () => null,
      getActiveTransactionIds: () => [...activeIds],
      rollbackTransaction: async (id: string) => {
        activeIds.delete(id);
        await rollbackTransaction(id);
      },
    } as unknown as MySQLAdapter;

    const tool = createExecuteCodeTool(adapter);
    const res = (await tool.handler(
      {
        code: `
          const tx = await mysql.transactions.begin();
          const c = await mysql.transactions.commit({ transactionId: tx.data.transactionId, extraKey: true });
          return c;
        `,
      },
      { timestamp: new Date(), requestId: "req-m1" } as RequestContext,
    )) as { success: boolean; result: { success: boolean } };

    expect(res.success).toBe(true);
    expect(res.result.success).toBe(false);
    expect(rollbackTransaction).toHaveBeenCalledWith("tx-fail-commit");
  });

  it("M2: closeProxyPools and destroyRouterAgents are safe idempotent teardown hooks", async () => {
    await expect(closeProxyPools()).resolves.toBeUndefined();
    expect(() => destroyRouterAgents()).not.toThrow();
  });

  it("L1: rotateAuditFilesNoFollow propagates symlink rejection instead of swallowing it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p148-l1-"));
    tempDirs.push(dir);
    const base = join(dir, "audit.jsonl");
    const target = join(dir, "real.txt");
    writeFileSync(target, "data\n");
    try {
      symlinkSync(target, `${base}.4`);
    } catch {
      return; // Skip if Windows unprivileged symlink creation is disabled
    }
    await expect(rotateAuditFilesNoFollow(base)).rejects.toThrow(/symlink/i);
  });

  it("L2: AuditLogger does not fabricate args on oversized entries that had no args", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p148-l2-"));
    tempDirs.push(dir);
    const logPath = join(dir, "audit.jsonl");
    const logger = new AuditLogger({
      enabled: true,
      logPath,
      redact: true,
      auditReads: true,
    });
    logger.log({
      timestamp: new Date().toISOString(),
      requestId: "req-l2",
      tool: "mysql_read_query",
      category: "read",
      scope: "read",
      durationMs: 1,
      success: false,
      error: "E".repeat(60_000),
    });
    await logger.flush();
    await logger.close();
    const { readFileSync } = await import("node:fs");
    const line = readFileSync(logPath, "utf8").trim();
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed["args"]).toBeUndefined();
  });

  it("L3: parseJsonlFile rejects non-regular files and symlinks", () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p148-l3-"));
    tempDirs.push(dir);
    const state = {
      offset: 0,
      toolStats: new Map(),
      resourceStats: new Map(),
      poolStatsByPid: new Map(),
    };
    parseJsonlFile(dir, state, "");
    expect(state.toolStats.size).toBe(0);
    const realFile = join(dir, "real.jsonl");
    const linkFile = join(dir, "link.jsonl");
    writeFileSync(realFile, '{"tool":"mysql_read_query","durationMs":1}\n');
    try {
      symlinkSync(realFile, linkFile);
    } catch {
      return;
    }
    parseJsonlFile(linkFile, state, "");
    expect(state.toolStats.size).toBe(0);
  });

  it("L4: loadConfigFile rejects placeholder authToken values", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p148-l4-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ authToken: "changeme" }));
    await expect(loadConfigFile(cfgPath)).rejects.toThrow(/placeholder/i);
  });

  it("L5: mapRowToAuditEntry degrades gracefully on malformed scopesJson/argsJson", () => {
    const entry = mapRowToAuditEntry({
      timestamp: "2026-12-11T00:00:00.000Z",
      requestId: "req-l5",
      tool: "mysql_read_query",
      category: "read",
      scope: "read",
      user: null,
      scopesJson: "{bad-json",
      argsJson: "{bad-json",
      durationMs: 2,
      success: 1,
    });
    expect(entry.scopes).toEqual([]);
    expect(entry.args).toBeUndefined();
  });

  it("L6: partitionClause and whereClause ignore whitespace-only strings", () => {
    expect(partitionClause("   ")).toBe("");
    expect(partitionClause(" dept_id ")).toBe("PARTITION BY dept_id");
    expect(whereClause("   ")).toBe("");
    expect(whereClause(" active = 1 ")).toBe("WHERE (active = 1)");
  });

  it("L7: migration init, apply, and rollback invalidate SchemaManager cache after DDL", async () => {
    const clearSchemaCache = vi.fn();
    let tableExists = 0;
    const executeReadQuery = vi.fn().mockImplementation(async (query: string) => {
      if (query.includes("information_schema.SCHEMATA")) {
        return { rows: [{ schema_exists: 1 }] };
      }
      if (query.includes("information_schema.TABLES")) {
        return { rows: [{ table_exists: tableExists }] };
      }
      if (query.includes("LIMIT 1") || query.includes("WHERE version = ?")) {
        if (tableExists === 1 && query.includes("migration_hash")) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              id: 1,
              version: "1.0.0",
              description: null,
              applied_by: null,
              applied_at: "2026-12-11",
              migration_hash: "abc",
              migration_sql: "CREATE TABLE t (id INT PRIMARY KEY)",
              source_system: null,
              rollback_sql: "DROP TABLE t",
              status: "applied",
            },
          ],
        };
      }
      return { rows: [] };
    });

    const executeWriteQuery = vi.fn().mockResolvedValue({ rows: [], rowsAffected: 1, lastInsertId: 1 });
    const adapter = {
      clearSchemaCache,
      executeReadQuery,
      executeWriteQuery,
      getDefaultDatabase: () => "testdb",
    } as unknown as MySQLAdapter;
    const ctx = { timestamp: new Date(), requestId: "req-l7" } as RequestContext;

    await createMigrationInitTool(adapter).handler({ database: "testdb" }, ctx);
    tableExists = 1;
    await createMigrationApplyTool(adapter).handler(
      { version: "1.0.0", migrationSql: "CREATE TABLE t (id INT PRIMARY KEY)", database: "testdb" },
      ctx,
    );
    executeReadQuery.mockImplementation(async (query: string) => {
      if (query.includes("information_schema.SCHEMATA")) return { rows: [{ schema_exists: 1 }] };
      if (query.includes("information_schema.TABLES")) return { rows: [{ table_exists: 1 }] };
      return {
        rows: [
          {
            id: 1,
            version: "1.0.0",
            description: null,
            applied_by: null,
            applied_at: "2026-12-11",
            migration_hash: "abc",
            migration_sql: "CREATE TABLE t (id INT PRIMARY KEY)",
            source_system: null,
            rollback_sql: "DROP TABLE t",
            status: "applied",
          },
        ],
      };
    });
    await createMigrationRollbackTool(adapter).handler({ version: "1.0.0", database: "testdb" }, ctx);

    expect(clearSchemaCache).toHaveBeenCalledTimes(3);
  });
});
