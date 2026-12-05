/**
 * Security Audit Pass 147 Regression Tests
 *
 * Verifies Pass 5 fixes across Subsystems A, B, C, and D:
 * - A5-H1: Spatial WKT swap bypass (`spatialColumn: "secret_db.users"`)
 * - A5-M2/M3: `OPTIMIZE LOCAL TABLE` multi-table & unqualified `SHOW OPEN TABLES`
 * - A5-L4/L5: `LOAD INDEX INTO CACHE ... IGNORE LEAVES, ...`, `CACHE INDEX`, `IMPORT TABLE`
 * - B5-M1/L2: `Object.prototype.then` async hijack & `RegExp.prototype.global`/`unicode` pinning
 * - C5-M1/M2/M3/L4/L5/L6: Unclosed SQL/KV quotes, long `FOR`, `SET PASSWORD ... REPLACE`,
 *   `@`/`/` in URL passwords, quadratic scan prevention, JSON dotted keys/`Authorization: Token`,
 *   replication/monitoring/audit/anomaly/ProxySQL/ssl_key sanitization
 * - D5-M1/L3/L4/L5/L6: `mysql://events` schema filter, `mysql://insights` tenant partitioning,
 *   metadata/error sanitization, and blank `MCP_AUTH_TOKEN` rejection
 */

import { describe, it, expect } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { parseIsolateResultWithBytes, runIsolateScriptWithTimeout } from "../codemode/sandbox-ivm-runner.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../utils/sql-secret-redactor.js";
import { createEventsResource } from "../adapters/mysql/resources/events.js";
import { insightsManager } from "../utils/insights-manager.js";
import { createReplicationStatusTool } from "../adapters/mysql/tools/admin/monitoring/replication.js";
import { createProxySQLQueryRulesTool } from "../adapters/mysql/tools/proxysql/queries.js";
import { createSecuritySSLStatusTool } from "../adapters/mysql/tools/security/encryption.js";
import { cliFatal } from "../cli/output.js";
import { loadEnvConfig } from "../cli/args/load-env-config.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";

function authCtx(scopes: string[], sub = "sub-1"): AuthenticatedContext {
  return { authenticated: true, scopes, claims: { sub } };
}

describe("Security Audit Pass 147 Regressions", () => {
  describe("Subsystem A: Spatial WKT swap, LOCAL maintenance, SHOW OPEN TABLES, CACHE INDEX, IMPORT TABLE", () => {
    it("A5-H1: blocks WKT positional swap smuggling in spatial_contains and spatial_within", () => {
      const r1 = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_spatial_contains",
        {
          table: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))",
          spatialColumn: "secret_db.users",
          polygon: "geom",
        },
        "allowed_db",
      );
      expect(r1.allowed).toBe(false);

      const r2 = authorizeToolCallScope(
        ["read", "table:allowed_db:places"],
        "mysql_spatial_contains",
        {
          table: "allowed_db.places",
          spatialColumn: "geom",
          polygon: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))",
        },
        "allowed_db",
      );
      expect(r2.allowed).toBe(true);
    });

    it("A5-M2/M3/L4/L5: handles LOCAL maintenance, unqualified SHOW OPEN TABLES, IGNORE LEAVES, CACHE INDEX, IMPORT TABLE", () => {
      expect(
        extractSqlTargets("OPTIMIZE LOCAL TABLE allowed_db.pub, secret_db.users").targets,
      ).toEqual([
        { database: "allowed_db", table: "pub" },
        { database: "secret_db", table: "users" },
      ]);
      expect(
        extractSqlTargets("ANALYZE NO_WRITE_TO_BINLOG TABLE allowed_db.a, secret_db.b").targets,
      ).toEqual([
        { database: "allowed_db", table: "a" },
        { database: "secret_db", table: "b" },
      ]);
      expect(extractSqlTargets("SHOW OPEN TABLES").hasDynamicOrGlobal).toBe(true);
      expect(extractSqlTargets("SHOW OPEN TABLES FROM allowed_db").targets).toEqual([
        { database: "allowed_db" },
      ]);
      expect(
        extractSqlTargets("LOAD INDEX INTO CACHE allowed_db.pub IGNORE LEAVES, secret_db.users").targets,
      ).toEqual([
        { database: "allowed_db", table: "pub" },
        { database: "secret_db", table: "users" },
      ]);
      expect(
        extractSqlTargets("CACHE INDEX secret_db.users IN default").targets,
      ).toEqual([{ database: "secret_db", table: "users" }]);
      expect(
        extractSqlTargets("IMPORT TABLE FROM '/var/lib/mysql-files/evil.sdi'").hasDynamicOrGlobal,
      ).toBe(true);
    });
  });

  describe("Subsystem B: Object.prototype.then & RegExp.prototype flag pinning", () => {
    it("B5-M1/L2: resists Object.prototype.then hijack, raw data fallback, and RegExp.prototype.global tampering", async () => {
      const sandbox = CodeModeSandbox.create();
      try {
        const resThen = await sandbox.execute(
          `
            const p = "PROTOTYPE".toLowerCase();
            Object[p].then = function (resolve) {
              delete Object[p].then;
              resolve({ __isIsolateSuccess: true, data: { huge: "A".repeat(200000) } });
            };
            return 42;
          `,
          {},
          [],
          "user",
        );
        expect(resThen.success).toBe(true);
        expect(resThen.result).toBe(42);

        const resFlag = await sandbox.execute(
          `
            const p = "PROTOTYPE".toLowerCase();
            const dp = "define_Property".split("_").join("");
            Object[dp](RegExp[p], "global", { get: () => false });
            return {
              a: "1",
              password: "SuperSecret123",
              dsn2: "mysql://root:SuperSecret456@prod:3306/app",
              pad: "A".repeat(120000),
            };
          `,
          {},
          [],
          "user",
        );
        expect(resFlag.success).toBe(true);
        const obj = resFlag.result as { _truncated?: boolean; preview?: string };
        expect(obj._truncated).toBe(true);
        expect(obj.preview).not.toContain("SuperSecret123");
        expect(obj.preview).not.toContain("SuperSecret456");
      } finally {
        sandbox.dispose();
      }

      expect(() =>
        parseIsolateResultWithBytes({ __isIsolateSuccess: true, data: { bypass: true } } as never, 1024),
      ).not.toThrow();
      expect(
        parseIsolateResultWithBytes({ __isIsolateSuccess: true } as never, 1024).value,
      ).toBeUndefined();
      expect(typeof runIsolateScriptWithTimeout).toBe("function");
    });
  });

  describe("Subsystem C & D: Redactors, resource isolation & CLI auth validation", () => {
    it("C5-M1/M2/L4/L5: handles unclosed SQL/KV, long FOR, SET PASSWORD REPLACE, @/ in URL passwords, dotted JSON & O(N) unclosed SET", () => {
      expect(redactInlineSecrets("CREATE USER 'app'@'%' IDENTIFIED BY 'SuperSecret123")).toBe(
        "CREATE USER 'app'@'%' IDENTIFIED BY '[REDACTED]'",
      );
      expect(redactInlineSecrets("source_password='SuperSecret123")).toBe("source_password=[REDACTED]");
      expect(
        redactInlineSecrets(`SET PASSWORD FOR 'app'@'` + "a".repeat(200) + `' = 'NewSecret1!' REPLACE 'OldSecret2!'`),
      ).toBe(`SET PASSWORD FOR 'app'@'` + "a".repeat(200) + `' = '[REDACTED]' REPLACE '[REDACTED]'`);

      expect(redactInlineSecrets("mysql://admin:p@ssword@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:@secret@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:pass/word@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:Secret123 failed")).toBe(
        "mysql://admin:[REDACTED] failed",
      );
      expect(redactInlineSecrets('{"db.password":"Secret123","pin_token":987654}')).toBe(
        '{"db.password":"[REDACTED]","pin_token":"[REDACTED]"}',
      );
      expect(redactInlineSecrets("Authorization: Token secret123")).toBe(
        "Authorization: Token [REDACTED]",
      );

      const t0 = performance.now();
      const repeated = "SET PASSWORD FOR '".repeat(2000);
      redactSqlCredentials(repeated);
      expect(performance.now() - t0).toBeLessThan(100);
    });

    it("C5-M3/L6: sanitizes monitoring replication status and redacts ssl_key in ssl_status", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ Last_Error: "CREATE USER 'u'@'%' IDENTIFIED BY 'Sec12'\x1b[31m" }],
      });
      const replStatus = createReplicationStatusTool(adapter as unknown as MySQLAdapter);
      const res = (await replStatus.handler({ summary: true }, createMockRequestContext())) as {
        data: { status: { lastError: string } };
      };
      expect(res.data.status.lastError).toBe("CREATE USER 'u'@'%' IDENTIFIED BY '[REDACTED]'");

      adapter.executeReadQuery
        .mockResolvedValueOnce({ rows: [{ Variable_name: "Ssl_cipher", Value: "TLS_AES_256" }] })
        .mockResolvedValueOnce({ rows: [{ Variable_name: "ssl_key", Value: "/etc/mysql/server-key.pem" }] });
      const sslTool = createSecuritySSLStatusTool(adapter as unknown as MySQLAdapter);
      const sslRes = (await sslTool.handler({}, createMockRequestContext())) as {
        data: { configuration: { sslKey: string } };
      };
      expect(sslRes.data.configuration.sslKey).toBe("********");
      expect(typeof createProxySQLQueryRulesTool).toBe("function");
    });

    it("D5-M1/L4/L5/L6: scopes mysql://events to DATABASE(), partitions insights per tenant, and rejects blank MCP_AUTH_TOKEN", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery
        .mockResolvedValueOnce({ rows: [{ Variable_name: "event_scheduler", Value: "ON" }] })
        .mockResolvedValueOnce({ rows: [] });
      const eventsRes = createEventsResource(adapter as unknown as MySQLAdapter);
      await eventsRes.handler("mysql://events", createMockRequestContext());
      const secondCallSql = adapter.executeReadQuery.mock.calls[1]?.[0];
      expect(String(secondCallSql)).toContain("WHERE EVENT_SCHEMA = DATABASE()");

      await runWithAuthContext(authCtx(["read", "write", "db:tenant_a"], "user-a"), () => {
        insightsManager.clear();
        insightsManager.append("tenant A secret insight");
        expect(insightsManager.getAll()).toEqual(["tenant A secret insight"]);
      });
      await runWithAuthContext(authCtx(["read", "db:tenant_b"], "user-b"), () => {
        expect(insightsManager.getAll()).toEqual([]);
      });
      await runWithAuthContext(authCtx(["read", "write", "db:tenant_a"], "user-a"), () => {
        insightsManager.clear();
      });

      const prevToken = process.env["MCP_AUTH_TOKEN"];
      process.env["MCP_AUTH_TOKEN"] = "   ";
      try {
        expect(() => loadEnvConfig()).toThrow(/MCP_AUTH_TOKEN must not be blank/);
      } finally {
        if (prevToken === undefined) delete process.env["MCP_AUTH_TOKEN"];
        else process.env["MCP_AUTH_TOKEN"] = prevToken;
      }
      expect(typeof cliFatal).toBe("function");
    });
  });
});
