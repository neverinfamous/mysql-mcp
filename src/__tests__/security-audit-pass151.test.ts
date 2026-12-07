/**
 * Security Audit Pass 151 Regression Tests
 *
 * Verifies Pass 9 fixes across Subsystems A, B, C, and D:
 * - B9-M1/D9-L1: Zero-whitespace `INTO@var` blocked across SQL safety, WHERE validator, and Code Mode readonly
 * - A9-H1/H2/H3/M4/L5: Exhaustive `RESTRICTED_WITHOUT_SQL_PARSER` blocks across server-wide read/sys/proxy/router/cluster/shell/config tools
 * - C9-M1: `authentication_string` SQL, KV, JSON, and variable redaction
 * - C9-L1/C9-L2/C9-L3: Idempotent `%` -> `%%` escaping (`withTokenEstimate`, `formatSuccessToolResult`,
 *   `formatErrorToolResult`, `buildValidationFailure`), `__proto__` own-property safety in `stripControlCharsDeep`,
 *   and `sanitizeLogText` in `collectFulltextFacets`
 * - D9-L2/D9-L3: `toExecuteParams` in `ConnectionPool.query` & `QueryExecutor.executeOnConnection` PS fallback,
 *   and `TransactionManager` rollback/destroy on commit or rollback error
 */

import { describe, it, expect, vi } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { validateWhereClause } from "../utils/validators.js";
import { isReadOnlyMysqlStatement } from "../codemode/readonly-context.js";
import {
  escapeSinglePercent,
  redactInlineSecrets,
  redactSensitiveVariableMap,
  sanitizeLogText,
  sanitizeLogValue,
  stripControlCharsDeep,
} from "../utils/log-sanitizer.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../adapters/mysql/tools/core/error-helpers.js";
import {
  formatErrorToolResult,
  formatSuccessToolResult,
} from "../adapters/database-adapter/tool-formatting.js";
import { buildValidationFailure } from "../adapters/mysql/tools/partitioning/helpers.js";
import { collectFulltextFacets } from "../adapters/mysql/tools/text/fulltext/helpers.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { QueryExecutor } from "../adapters/mysql/mysql-adapter/queries.js";
import { TransactionManager } from "../adapters/mysql/mysql-adapter/transactions.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { PoolConnection } from "mysql2/promise";
import { createMockMySQLAdapter } from "./mocks/index.js";

describe("Security Audit Pass 151 Regressions", () => {
  it("B9-M1/D9-L1: blocks zero-whitespace INTO@var across SQL safety, WHERE, and readonly barrier", () => {
    expect(() => validateSqlSafety("SELECT 'secret' INTO@leaked", false)).toThrow();
    expect(() => validateSqlSafety("SELECT 1 INTO@leaked FROM users", true)).toThrow();
    expect(() => validateWhereClause("1=1 INTO@leaked")).toThrow();
    expect(isReadOnlyMysqlStatement("SELECT id INTO@stolen FROM users LIMIT 1")).toBe(false);
    expect(isReadOnlyMysqlStatement("TABLE users INTO@stolen")).toBe(false);
    expect(isReadOnlyMysqlStatement("WITH c AS (SELECT 1) SELECT * FROM c INTO@stolen")).toBe(false);
  });

  it("A9-H1/H2/H3/M4/L5: denies all server-wide monitoring/shell/replication/proxy/router/cluster/config tools to db:* tokens", () => {
    const dbRestricted = ["read", "write", "db:appdb"];
    const serverWideTools = [
      "mysql_innodb_status",
      "mysqlsh_check_upgrade",
      "mysql_slave_status",
      "mysql_replication_status",
      "mysql_master_status",
      "mysql_gtid_status",
      "mysql_replication_lag",
      "proxysql_servers",
      "proxysql_connection_pool",
      "proxysql_status",
      "proxysql_runtime_status",
      "proxysql_memory_stats",
      "proxysql_global_variables",
      "mysql_router_status",
      "mysql_router_routes",
      "mysql_router_pool_status",
      "mysql_router_metadata_status",
      "mysql_router_route_status",
      "mysql_router_route_health",
      "mysql_router_route_connections",
      "mysql_router_route_destinations",
      "mysql_router_route_blocked_hosts",
      "mysql_gr_status",
      "mysql_gr_members",
      "mysql_gr_primary",
      "mysql_gr_transactions",
      "mysql_gr_flow_control",
      "mysql_cluster_status",
      "mysql_cluster_instances",
      "mysql_cluster_topology",
      "mysql_cluster_router_status",
      "mysql_cluster_switchover",
      "mysql_show_variables",
      "mysql_show_status",
      "mysql_server_health",
      "mysql_buffer_pool_stats",
      "mysql_security_ssl_status",
      "mysql_security_firewall_status",
      "mysqlsh_version",
      "mysql_security_password_validate",
    ];

    for (const tool of serverWideTools) {
      expect(authorizeToolCallScope(dbRestricted, tool, {}, "appdb").allowed).toBe(false);
      expect(authorizeToolCallScope(["read"], tool, {}, "appdb").allowed).toBe(true);
    }
  });

  it("C9-M1: redacts authentication_string across SQL, KV, JSON, and variable maps", () => {
    const sqlOut = sanitizeLogText(
      "UPDATE mysql.user SET authentication_string = 'MyS3cretPass!' WHERE User = 'app'",
    );
    expect(sqlOut).not.toContain("MyS3cretPass!");
    expect(sqlOut).toContain("[REDACTED]");

    expect(redactInlineSecrets('{"authentication_string":"TopSec"}')).toBe(
      '{"authentication_string":"[REDACTED]"}',
    );
    expect(redactInlineSecrets("authentication_string=Secret123")).toBe(
      "authentication_string=[REDACTED]",
    );
    expect(sanitizeLogValue({ authentication_string: "SecretObj" })).toEqual({
      authentication_string: "[REDACTED]",
    });
    expect(redactSensitiveVariableMap({ authentication_string: "val" })).toEqual({
      authentication_string: "********",
    });
  });

  it("C9-L1/L2/L3: idempotent % escaping, __proto__ own-property safety, and sanitized fulltext facet warnings", async () => {
    expect(escapeSinglePercent("100% safe %s")).toBe("100%% safe %%s");
    expect(escapeSinglePercent("already 100%% escaped")).toBe("already 100%% escaped");

    const tokErr = withTokenEstimate({ success: false, error: "bad %s error 100%" });
    expect(tokErr["error"]).toBe("bad %%s error 100%%");

    const handlerErr = formatHandlerErrorResponse(new Error("boom %s"));
    const wrappedErr = formatSuccessToolResult(handlerErr, true);
    expect(JSON.stringify(wrappedErr.structuredContent)).toContain("boom %%s");
    expect(JSON.stringify(wrappedErr.structuredContent)).not.toContain("boom %%%%s");

    const directErr = formatErrorToolResult("bad %d input", true);
    expect(JSON.stringify(directErr.structuredContent)).toContain("bad %%d input");

    const partFail = buildValidationFailure("\x1b[31merr 100%\x1b[0m\nbad");
    expect(partFail.error).not.toContain("\x1b");
    expect(partFail.error).not.toContain("\n");
    expect(partFail.error).toContain("100%%");

    const protoInput = JSON.parse('{"__proto__":{"polluted":true},"ok":"val\\u0007"}') as unknown;
    const cleaned = stripControlCharsDeep(protoInput) as Record<string, unknown>;
    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(Object.hasOwn(cleaned, "__proto__")).toBe(true);
    expect(cleaned["ok"]).toBe("val");

    const mockAdapter = createMockMySQLAdapter();
    mockAdapter.executeReadQuery
      .mockRejectedValueOnce(new Error("count failed Bearer topsecret.token\x1b[31m\nnext"))
      .mockResolvedValue({ rows: [] });
    const facetRes = await collectFulltextFacets(
      mockAdapter as unknown as MySQLAdapter,
      "articles",
      ["category"],
      "MATCH(body) AGAINST(? IN BOOLEAN MODE)",
      "IN BOOLEAN MODE",
      "test",
      10,
    );
    expect(facetRes.warnings?.[0]).toContain("[REDACTED]");
    expect(facetRes.warnings?.[0]).not.toContain("topsecret.token");
    expect(facetRes.warnings?.[0]).not.toContain("\x1b");
    expect(facetRes.warnings?.[0]).not.toContain("\n");
  });

  it("D9-L2/D9-L3: applies toExecuteParams on .query() / PS fallback and rollbacks or destroys dirty tx connections", async () => {
    const queryCalls: { sql: string; params: unknown }[] = [];
    const fakeConn = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        queryCalls.push({ sql, params });
        return [[], []];
      }),
      execute: vi.fn(async () => {
        const err = new Error("ER_UNSUPPORTED_PS") as Error & { code?: string };
        err.code = "ER_UNSUPPORTED_PS";
        throw err;
      }),
      release: vi.fn(),
    };
    const pool = new ConnectionPool({ host: "localhost", user: "root", database: "test" });
    (pool as unknown as { pool: { getConnection: () => Promise<unknown>; releaseConnection: () => void } }).pool = {
      getConnection: async () => fakeConn,
      releaseConnection: vi.fn(),
    };

    await pool.query("SELECT ?", [{ nested: 1 }, undefined]);
    const poolSelectCall = queryCalls.find((c) => c.sql === "SELECT ?");
    expect(poolSelectCall?.params).toEqual(['{"nested":1}', null]);

    const mockAdapter = {
      ...createMockMySQLAdapter(),
      pool: { query: fakeConn.query, execute: fakeConn.execute },
      ensureConnection: vi.fn(),
    };
    const executor = new QueryExecutor(mockAdapter as unknown as MySQLAdapter);
    await executor.executeOnConnection(
      fakeConn as unknown as PoolConnection,
      "SELECT ?",
      [{ ok: true }, undefined],
      true,
    );
    const execCalls = queryCalls.filter((c) => c.sql === "SELECT ?");
    expect(execCalls[1]?.params).toEqual(['{"ok":true}', null]);

    // D9-L3: commit failure triggers rollback; rollback failure triggers destroy()
    const txConn1 = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => {
        throw new Error("commit fail");
      }),
      rollback: vi.fn(async () => undefined),
      destroy: vi.fn(),
      release: vi.fn(),
    };
    const txConn2 = {
      beginTransaction: vi.fn(async () => undefined),
      commit: vi.fn(async () => {
        throw new Error("commit fail 2");
      }),
      rollback: vi.fn(async () => {
        throw new Error("rollback fail 2");
      }),
      destroy: vi.fn(),
      release: vi.fn(),
    };
    const txAdapter = {
      activeTransactions: new Map<string, PoolConnection>([
        ["tx-1", txConn1 as unknown as PoolConnection],
        ["tx-2", txConn2 as unknown as PoolConnection],
      ]),
      pool: { releaseConnection: vi.fn() },
    };
    const txMgr = new TransactionManager(txAdapter as unknown as MySQLAdapter);

    await expect(txMgr.commitTransaction("tx-1")).rejects.toThrow("commit fail");
    expect(txConn1.rollback).toHaveBeenCalledTimes(1);
    expect(txConn1.destroy).not.toHaveBeenCalled();
    expect(txAdapter.pool.releaseConnection).toHaveBeenCalledWith(txConn1);

    await expect(txMgr.commitTransaction("tx-2")).rejects.toThrow("commit fail 2");
    expect(txConn2.destroy).toHaveBeenCalledTimes(1);
    expect(txAdapter.pool.releaseConnection).toHaveBeenCalledTimes(1);
  });
});
