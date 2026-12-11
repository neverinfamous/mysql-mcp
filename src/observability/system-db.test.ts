import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { SystemDb } from "./system-db.js";
import crypto from "crypto";
import fs from "fs";
import path from "path";

import os from "os";

describe("SystemDb", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `mysql-mcp-sysdb-${crypto.randomUUID()}-`),
    );
    dbPath = path.join(tmpDir, "system.sqlite");
  });

  afterEach(() => {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore EBUSY errors on Windows
    }
  });

  it("should initialize database and create tables", async () => {
    const db = new SystemDb({ dbPath });
    await db.init();
    
    expect(fs.existsSync(dbPath)).toBe(true);
    db.close();
  });

  it("should save and load metrics snapshots via getDb()", async () => {
    const db = new SystemDb({ dbPath });
    await db.init();

    const sqliteDb = db.getDb();
    
    // Insert dummy record
    const stmt = sqliteDb.prepare(`
      INSERT INTO metrics_snapshots (timestamp, tool, calls, errors, p50, p95, p99, tokens)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    
    stmt.run(new Date().toISOString(), "test_tool", 5, 1, 20, 30, 40, 500);

    // Verify record
    const row = sqliteDb.prepare("SELECT * FROM metrics_snapshots WHERE tool = ?").get("test_tool") as { tool: string; calls: number; errors: number; tokens: number };
    
    expect(row).toBeDefined();
    expect(row.tool).toBe("test_tool");
    expect(row.calls).toBe(5);

    db.close();
  });

  it("should gracefully handle missing better-sqlite3 or uninitialized state", async () => {
    const db = new SystemDb({ dbPath });
    // Don't call init()
    expect(() => db.close()).not.toThrow();
    expect(() => db.getDb()).toThrow("SystemDb not initialized");
  });

  it("should catch and log initialization errors", async () => {
    // A path that is completely invalid should cause SQLite or mkdir to throw.
    // By pointing to a file as a directory, it throws ENOTDIR on both OSes.
    const invalidDb = new SystemDb({ dbPath: path.join(__dirname, "system-db.test.ts", "invalid.sqlite") });
    await expect(invalidDb.init()).rejects.toThrow();
  });

  it("should configure cache_size/temp_store pragmas and optimal query plans post-ANALYZE", async () => {
    const db = new SystemDb({ dbPath });
    await db.init();
    const sqlite = db.getDb();

    expect(sqlite.pragma("cache_size", { simple: true })).toBe(-16000);
    expect(sqlite.pragma("temp_store", { simple: true })).toBe(2); // MEMORY

    const ins = sqlite.prepare(
      "INSERT INTO audit_logs (timestamp, requestId, tool, category, scope, user, durationMs, success, tokenEstimate, completionTokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    sqlite.transaction(() => {
      const base = Date.now() - 3600_000;
      for (let i = 0; i < 500; i++) {
        const ts = new Date(base + i * 1000).toISOString();
        ins.run(ts, `req-${String(i)}`, i % 10 === 0 ? "mysql_write_query" : "mysql_read_query", i % 10 === 0 ? "write" : "read", "read", "u1", 5, i % 20 === 0 ? 0 : 1, 50, 25);
      }
    }).immediate();
    sqlite.exec("ANALYZE");

    const searchCountPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) as c FROM audit_logs WHERE 1=1 AND tool = 'mysql_read_query'")
      .all() as { detail: string }[];
    expect(searchCountPlan.map((r) => r.detail).join(" ")).toContain("USING COVERING INDEX");

    const searchTopIdsPlan = sqlite
      .prepare("EXPLAIN QUERY PLAN WITH top_ids AS (SELECT id FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT 50 OFFSET 0) SELECT a.* FROM top_ids CROSS JOIN audit_logs a ON a.id = top_ids.id ORDER BY a.timestamp DESC, a.id DESC")
      .all() as { detail: string }[];
    const topIdsDetail = searchTopIdsPlan.map((r) => r.detail).join(" ");
    expect(topIdsDetail).toContain("SEARCH a USING INTEGER PRIMARY KEY");
    expect(topIdsDetail).not.toContain("SCAN a ");

    for (const table of [
      "audit_logs",
      "metrics_snapshots",
      "cache_metrics_snapshots",
      "resource_metrics_snapshots",
    ] as const) {
      const prunePlan = sqlite
        .prepare(`EXPLAIN QUERY PLAN DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE (timestamp, id) <= ('2026-12-11', 10) ORDER BY timestamp ASC, id ASC LIMIT 1500)`)
        .all() as { detail: string }[];
      const pruneDetail = prunePlan.map((r) => r.detail).join(" ");
      expect(pruneDetail).toContain(`SEARCH ${table} USING COVERING INDEX`);
    }

    db.close();
  });
});
