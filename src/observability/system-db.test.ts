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
});
