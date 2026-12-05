/**
 * Security Audit Pass 153 Regression Tests
 *
 * Verifies Pass 11 fixes across Subsystems D, A, B, and C:
 * - D11-H1: `DESCRIBE ANALYZE` / `DESC ANALYZE` DML/DDL blocked in `validateSqlSafety` + no `skipReadonlyCheck` in `executeReadQuery`
 * - D11-L1: `mysql_optimizer_trace` & `TransactionManager.beginTransaction` destroy dirty pooled connections on cleanup/isolation failures
 * - D11-L2: `GET [CURRENT|STACKED] DIAGNOSTICS` blocked on pooled connections
 * - A11-L1: `where` / `filter` / `condition` arguments scanned for cross-schema `other_db.func()` stored functions
 * - B11-L1: `access_key`, `signing_key`, `master_key`, and hyphenated/compact key variants redacted in Code Mode result & snapshot
 * - C11-L1/C11-L2: Backticked/qualified secret columns, unquoted qualified password RHS, charset introducers (`_utf8mb4'...'`, `N'...'`), and `:=` SQL assignments
 */

import { describe, it, expect, vi } from "vitest";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { MySQLAdapter } from "../adapters/mysql/mysql-adapter/mysql-adapter.js";
import { QueryExecutor } from "../adapters/mysql/mysql-adapter/queries.js";
import { TransactionManager } from "../adapters/mysql/mysql-adapter/transactions.js";
import { createOptimizerTraceTool } from "../adapters/mysql/tools/performance/optimizer-trace.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { runInReadonlyContext } from "../codemode/readonly-context.js";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { sanitizeResultWithBytes } from "../codemode/sanitize.js";
import { SANDBOX_SNAPSHOT_CODE } from "../codemode/sandbox-ivm-bootstrap.js";
import { redactInlineSecrets, sanitizeLogText } from "../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../utils/sql-secret-redactor.js";
import { stripControlCharsDeep } from "../utils/control-char-sanitizer.js";
import type { PoolConnection } from "mysql2/promise";
import { createMockRequestContext } from "./mocks/index.js";

describe("Security Audit Pass 153 Regressions", () => {
  it("D11-H1/L2: blocks DESCRIBE/DESC ANALYZE mutating queries in read-only mode, enforces readonly context in executeReadQuery, and blocks GET DIAGNOSTICS on pooled connections", async () => {
    expect(() =>
      validateSqlSafety("DESCRIBE ANALYZE UPDATE app.users u JOIN app.users u2 ON u.id=u2.id SET u.role='admin'", true),
    ).toThrow();
    expect(() => validateSqlSafety("DESC ANALYZE DELETE t1 FROM app.t1 JOIN app.t2 ON t1.id=t2.id", true)).toThrow();
    expect(() => validateSqlSafety("DESCRIBE ANALYZE INSERT INTO app.users VALUES (1)", true)).toThrow();
    expect(() => validateSqlSafety("DESCRIBE ANALYZE SELECT * FROM app.users", true)).not.toThrow();
    expect(() => validateSqlSafety("DESC app.users", true)).not.toThrow();

    expect(() => validateSqlSafety("GET DIAGNOSTICS @leaked = NUMBER", false)).toThrow();
    expect(() => validateSqlSafety("GET CURRENT DIAGNOSTICS @leaked = ROW_COUNT", false)).toThrow();
    expect(() => validateSqlSafety("GET STACKED DIAGNOSTICS CONDITION 1 @msg = MESSAGE_TEXT", false)).toThrow();

    // Verify MySQLAdapter.executeReadQuery delegates without skipReadonlyCheck = true
    const executeQueryCalls: unknown[][] = [];
    const adapter = new MySQLAdapter();
    (adapter as unknown as { connected: boolean }).connected = true;
    (adapter as unknown as { executor: QueryExecutor }).executor = {
      executeQuery: vi.fn(async (...args: unknown[]) => {
        executeQueryCalls.push(args);
        return { rows: [], rowsAffected: 0, executionTimeMs: 1 };
      }),
    } as unknown as QueryExecutor;

    await runInReadonlyContext(true, () => adapter.executeReadQuery("SELECT 1"));
    expect(executeQueryCalls[0]?.[3]).toBeUndefined();
  });

  it("D11-L1: destroys dirty pooled connections on optimizer_trace cleanup failure and beginTransaction isolation failure", async () => {
    const destroySpy = vi.fn();
    const releaseSpy = vi.fn();
    const dirtyConn = {
      query: vi.fn(async (sql: string) => {
        if (sql === "ROLLBACK") throw new Error("interrupted rollback");
        return [[], []];
      }),
      destroy: destroySpy,
      release: releaseSpy,
    };
    const pool = {
      getConnection: vi.fn(async () => dirtyConn),
      releaseConnection: vi.fn(),
      destroyConnection: vi.fn((c: { destroy: () => void }) => c.destroy()),
    };
    const fakeAdapter = { getPool: () => pool };
    const traceTool = createOptimizerTraceTool(fakeAdapter as unknown as MySQLAdapter);
    await traceTool.handler({ query: "SELECT 1" }, createMockRequestContext());
    expect(pool.destroyConnection).toHaveBeenCalledWith(dirtyConn);
    expect(destroySpy).toHaveBeenCalledTimes(1);
    expect(pool.releaseConnection).not.toHaveBeenCalled();

    const beginConn = {
      query: vi.fn(async (sql: string) => {
        if (sql.startsWith("SET TRANSACTION ISOLATION LEVEL")) return [[], []];
        return [[], []];
      }),
      beginTransaction: vi.fn(async () => {
        throw new Error("begin fail");
      }),
      destroy: vi.fn(),
      release: vi.fn(),
    };
    const txPool = new ConnectionPool({ host: "localhost", user: "root", database: "test" });
    (
      txPool as unknown as {
        pool: { getConnection: () => Promise<unknown>; releaseConnection: () => void };
      }
    ).pool = {
      getConnection: async () => beginConn,
      releaseConnection: vi.fn(),
    };
    const txAdapter = {
      activeTransactions: new Map<string, PoolConnection>(),
      ensureConnection: vi.fn(async () => undefined),
      getMaxConcurrentTransactions: () => 5,
      pool: txPool,
    };
    const txMgr = new TransactionManager(txAdapter as unknown as MySQLAdapter);
    await expect(txMgr.beginTransaction("READ COMMITTED")).rejects.toThrow("begin fail");
    expect(beginConn.destroy).toHaveBeenCalledTimes(1);
    expect(txPool.getStats().active).toBe(0);
  });

  it("A11-L1: scans where/filter/condition arguments for cross-schema db.func() calls", () => {
    expect(
      authorizeToolCallScope(
        ["read", "db:appdb"],
        "mysql_export_table",
        { table: "appdb.public_items", where: "secret_db.leak_fn(id) = 1" },
        "appdb",
      ).allowed,
    ).toBe(false);

    expect(
      authorizeToolCallScope(
        ["read", "table:appdb:public_items"],
        "mysql_stats_sampling",
        { table: "appdb.public_items", filter: "secret_db.probe(id) = 1" },
        "appdb",
      ).allowed,
    ).toBe(false);

    expect(
      authorizeToolCallScope(
        ["read", "table:appdb:public_items"],
        "mysql_export_table",
        { table: "appdb.public_items", where: "appdb.safe_fn(id) = 1" },
        "appdb",
      ).allowed,
    ).toBe(false);

    expect(
      authorizeToolCallScope(
        ["read", "db:appdb"],
        "mysql_export_table",
        { table: "appdb.public_items", where: "appdb.safe_fn(id) = 1" },
        "appdb",
      ).allowed,
    ).toBe(true);
  });

  it("B11-L1 & C11-L1/L2: aligns Code Mode sensitive keys and redacts qualified backticked secrets, introducers, and := assignments", () => {
    const redacted = sanitizeResultWithBytes(
      {
        access_key: "AKIAEXAMPLE123",
        signing_key: "sign-secret-123",
        master_key: "master-secret-123",
        accessKey: "AKIA2",
        "api-key": "k-1",
      },
      64 * 1024,
    ).value;
    expect(redacted).toEqual({
      access_key: "[REDACTED]",
      signing_key: "[REDACTED]",
      master_key: "[REDACTED]",
      accessKey: "[REDACTED]",
      "api-key": "[REDACTED]",
    });
    expect(SANDBOX_SNAPSHOT_CODE).toContain("signing[_-]?key");
    expect(SANDBOX_SNAPSHOT_CODE).toContain("master[_-]?key");

    expect(sanitizeLogText("UPDATE app_cfg u SET u.`secret_key` = 'sk_live_123'")).not.toContain("sk_live_123");
    expect(sanitizeLogText("UPDATE mysql.cfg SET `mysql`.`cfg`.`api_key` = 'key_999'")).not.toContain("key_999");
    expect(sanitizeLogText("UPDATE mysql.user u SET u.`authentication_string` = raw_hash_value")).not.toContain(
      "raw_hash_value",
    );

    expect(redactInlineSecrets("UPDATE mysql.user SET authentication_string = _utf8mb4'SecretPass123'")).not.toContain(
      "SecretPass123",
    );
    expect(redactInlineSecrets("CREATE USER 'u'@'localhost' IDENTIFIED BY _utf8mb4'SecretPass123'")).not.toContain(
      "SecretPass123",
    );
    expect(redactSqlCredentials("ALTER USER 'u'@'localhost' IDENTIFIED BY N'NatPass123'")).not.toContain("NatPass123");
    expect(redactInlineSecrets("SET @password := 'SecretPass123'")).not.toContain("SecretPass123");
    expect(redactInlineSecrets("SET @secret := 'TopSec999'")).not.toContain("TopSec999");
  });

  it("preserves Buffer, typed arrays, Date, and RegExp inside stripControlCharsDeep while sanitizing nested strings", () => {
    const rawBuf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    const typedArr = new Uint8Array([1, 2, 3]);
    const dateVal = new Date("2026-01-01T00:00:00.000Z");
    const regexVal = /^abc$/i;

    const sanitized = stripControlCharsDeep({
      rawBuf,
      typedArr,
      dateVal,
      regexVal,
      dirty: "ok\x1b[31m\x07",
      nested: [{ msg: "hi\x00there" }],
    }) as Record<string, unknown>;

    expect(Buffer.isBuffer(sanitized.rawBuf)).toBe(true);
    expect(sanitized.rawBuf).toBe(rawBuf);
    expect(sanitized.typedArr).toBe(typedArr);
    expect(sanitized.dateVal).toBe(dateVal);
    expect(sanitized.regexVal).toBe(regexVal);
    expect(sanitized.dirty).toBe("ok");
    expect(sanitized.nested).toEqual([{ msg: "hithere" }]);
  });
});
