/**
 * Security Audit Pass 152 Regression Tests
 *
 * Verifies Pass 10 fixes across Subsystems A, B, C, and D:
 * - D10-M1: Pooled `FLUSH TABLES ... WITH READ LOCK` / `FOR EXPORT` rejection + `ConnectionPool.destroyConnection`
 * - A10-L2: Schema-qualified stored function calls (`db.func()`) target extraction
 * - B10-L1: `DESCRIBE ANALYZE` / `DESC ANALYZE` DML/DDL guard parity in `isReadOnlyMysqlStatement`
 * - C10-L1/C10-L2/C10-L3: Backtick SQL credential assignments, idempotent `escapeSinglePercent` in
 *   `makeMigrationResponse` & `mysql_table_stats`, and `authentication_string` in Code Mode output & snapshot
 */

import { describe, it, expect, vi } from "vitest";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { createFlushTablesTool } from "../adapters/mysql/tools/admin/maintenance.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { TransactionManager } from "../adapters/mysql/mysql-adapter/transactions.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { isReadOnlyMysqlStatement } from "../codemode/readonly-context.js";
import { redactInlineSecrets, sanitizeLogText } from "../utils/log-sanitizer.js";
import { makeMigrationResponse } from "../adapters/mysql/tools/migration/helpers.js";
import { createTableStatsTool } from "../adapters/mysql/tools/performance/analysis/table-stats.js";
import { sanitizeResultWithBytes } from "../codemode/sanitize.js";
import { SANDBOX_SNAPSHOT_CODE } from "../codemode/sandbox-ivm-bootstrap.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { PoolConnection } from "mysql2/promise";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";

describe("Security Audit Pass 152 Regressions", () => {
  it("D10-M1: blocks pooled FLUSH TABLES WITH READ LOCK / FOR EXPORT and tracks active count in destroyConnection", async () => {
    expect(() => validateSqlSafety("FLUSH TABLES WITH READ LOCK", false)).toThrow();
    expect(() => validateSqlSafety("FLUSH TABLES users WITH READ LOCK", false)).toThrow();
    expect(() => validateSqlSafety("FLUSH TABLES users FOR EXPORT", false)).toThrow();
    expect(() => validateSqlSafety("FLUSH TABLES users", false)).not.toThrow();

    const mockAdapter = createMockMySQLAdapter();
    const flushTool = createFlushTablesTool(mockAdapter as unknown as MySQLAdapter);
    const lockRes = (await flushTool.handler(
      { withReadLock: true },
      createMockRequestContext(),
    )) as { success: boolean; error?: string };
    expect(lockRes.success).toBe(false);
    expect(lockRes.error).toContain("session-scoped locks");
    expect(mockAdapter.executeQuery).not.toHaveBeenCalled();

    const exportRes = (await flushTool.handler(
      { tables: ["users"], forExport: true },
      createMockRequestContext(),
    )) as { success: boolean; error?: string };
    expect(exportRes.success).toBe(false);
    expect(mockAdapter.executeQuery).not.toHaveBeenCalled();

    const destroySpy = vi.fn();
    const rollbackFailConn = {
      query: vi.fn().mockResolvedValue([[], []]),
      rollback: vi.fn(async () => {
        throw new Error("rollback error");
      }),
      destroy: destroySpy,
      release: vi.fn(),
    };
    const pool = new ConnectionPool({ host: "localhost", user: "root", database: "test" });
    (
      pool as unknown as {
        pool: { getConnection: () => Promise<unknown>; releaseConnection: () => void };
      }
    ).pool = {
      getConnection: async () => rollbackFailConn,
      releaseConnection: vi.fn(),
    };

    const conn = await pool.getConnection();
    expect(pool.getStats().active).toBe(1);

    const txAdapter = {
      activeTransactions: new Map<string, PoolConnection>([
        ["tx-dirty", conn],
      ]),
      pool,
    };
    const txMgr = new TransactionManager(txAdapter as unknown as MySQLAdapter);
    await expect(txMgr.rollbackTransaction("tx-dirty")).rejects.toThrow("rollback error");
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(pool.getStats().active).toBe(0);
  });

  it("A10-L2: extracts schema-qualified stored function calls (db.func()) for OAuth scope enforcement", () => {
    const res = extractSqlTargets("SELECT secret_db.leak_fn(1, other_db.fn2()) FROM allowed_db.pub");
    expect(res.targets).toContainEqual({ database: "secret_db" });
    expect(res.targets).toContainEqual({ database: "other_db" });
    expect(res.targets).toContainEqual({ database: "allowed_db", table: "pub" });

    expect(
      authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_read_query",
        { query: "SELECT secret_db.leak_fn()" },
        "allowed_db",
      ).allowed,
    ).toBe(false);
    expect(
      authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_read_query",
        { query: "SELECT secret_db.leak_fn() FROM allowed_db.pub" },
        "allowed_db",
      ).allowed,
    ).toBe(false);
    expect(
      authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_read_query",
        { query: "SELECT allowed_db.safe_fn()" },
        "allowed_db",
      ).allowed,
    ).toBe(true);
  });

  it("B10-L1: enforces ANALYZE DML/DDL guard on DESCRIBE ANALYZE and DESC ANALYZE", () => {
    expect(isReadOnlyMysqlStatement("DESCRIBE ANALYZE DELETE FROM users")).toBe(false);
    expect(isReadOnlyMysqlStatement("DESC ANALYZE UPDATE users SET role='admin'")).toBe(false);
    expect(isReadOnlyMysqlStatement("DESC ANALYZE INSERT INTO users VALUES (1)")).toBe(false);
    expect(isReadOnlyMysqlStatement("DESCRIBE ANALYZE SELECT * FROM users")).toBe(true);
    expect(isReadOnlyMysqlStatement("DESC ANALYZE FORMAT=JSON SELECT 1")).toBe(true);
    expect(isReadOnlyMysqlStatement("DESCRIBE users")).toBe(true);
  });

  it("C10-L1/L2/L3: redacts backtick SQL creds, avoids double-% escaping, and redacts authentication_string in Code Mode", async () => {
    const sqlBacktick = sanitizeLogText(
      "UPDATE mysql.user SET `authentication_string` = '$A$005$salt$hash' WHERE User = 'root'",
    );
    expect(sqlBacktick).not.toContain("$A$005$salt$hash");
    expect(sqlBacktick).toContain("[REDACTED]");

    const masterPw = redactInlineSecrets("CHANGE MASTER TO `MASTER_PASSWORD` = 'secret123'");
    expect(masterPw).not.toContain("secret123");
    expect(masterPw).toContain("[REDACTED]");

    expect(redactInlineSecrets("`authentication_string`='sec999'")).not.toContain("sec999");

    const migRes = makeMigrationResponse({
      success: false as const,
      error: "Migration v1%%2 failed 100%",
      code: "QUERY_ERROR",
      category: "query",
      recoverable: false,
    });
    expect(migRes.error).toBe("Migration v1%%2 failed 100%%");

    const mockAdapter = createMockMySQLAdapter();
    mockAdapter.executeReadQuery.mockResolvedValueOnce({ rows: [] });
    const tableStats = createTableStatsTool(mockAdapter as unknown as MySQLAdapter);
    const tsRes = (await tableStats.handler(
      { table: "foo%%bar" },
      createMockRequestContext(),
    )) as { error: string };
    expect(tsRes.error).toBe("Table 'foo%%bar' does not exist");

    const sanitizedCodeResult = sanitizeResultWithBytes(
      {
        user: "root",
        authentication_string: "$A$005$salt$secrethash",
      },
      64 * 1024,
    ).value;
    expect(sanitizedCodeResult).toEqual({
      user: "root",
      authentication_string: "[REDACTED]",
    });
    expect(SANDBOX_SNAPSHOT_CODE).toContain("authentication_string");
  });
});
