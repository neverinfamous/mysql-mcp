/**
 * Security Audit Pass 150 Regression Tests
 *
 * Verifies Pass 8 fixes across Subsystems A, B, C, and D:
 * - B8-L1/L2: `reportProgress` input/secret bounds & `topLevel` manifest cache identity check
 * - D8-M1/C8-H1: Pooled `HANDLER`, `INTO @var`, `:=`, and advisory lock blocks across SQL, WHERE, and read-only
 * - D8-L1/D8-L2: Case-insensitive `authorizeResourceScope`, help enforcement, and `cacheScope: "private"`
 * - A8-H1/A8-H2/A8-H3/A8-M1/A8-M2/A8-L1: Server-wide tool restrictions, bloat/index-audit scope filtering,
 *   `mysql_migration_record` target enforcement, and HTTP `/metrics` scope enforcement
 * - C8-H2/C8-H3/C8-M4/C8-M5/C8-M6/C8-L7: DB URL `@host:port` redaction, bracket/hash-fn KV redaction,
 *   wrapped `WHERE (...)`, deep `stripControlCharsDeep`, and warning/migration error sanitization
 */

import { describe, it, expect, vi } from "vitest";
import { authorizeToolCallScope, authorizeResourceScope } from "../auth/scope-enforcement.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { validateWhereClause } from "../utils/validators.js";
import { isReadOnlyMysqlStatement } from "../codemode/readonly-context.js";
import { redactInlineSecrets, stripControlCharsDeep } from "../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../utils/sql-secret-redactor.js";
import { createReportProgressBinding } from "../codemode/api/mysql-api/bindings.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { createSchemaResource } from "../adapters/mysql/resources/schema.js";
import { createHealthResource } from "../adapters/mysql/resources/health.js";
import { createDetectBloatRiskTool } from "../adapters/mysql/tools/performance/anomaly-detection.js";
import { createIndexRecommendationTool } from "../adapters/mysql/tools/performance/index-audit/tool.js";
import { detectMissingFkIndexes } from "../adapters/mysql/tools/performance/index-audit/helpers.js";
import { whereClause } from "../adapters/mysql/tools/stats/window/helpers.js";
import { createJsonStatsTool } from "../adapters/mysql/tools/json/enhanced/stats.js";
import { createJsonNormalizeTool } from "../adapters/mysql/tools/json/enhanced/normalize.js";
import { makeMigrationResponse } from "../adapters/mysql/tools/migration/helpers.js";
import { createTableStatsTool } from "../adapters/mysql/tools/performance/analysis/table-stats.js";
import { HttpTransport } from "../transports/http/server/http-transport.js";
import { progressFactory } from "../progress/index.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";

function authCtx(scopes: string[], sub = "user-a"): AuthenticatedContext {
  return { authenticated: true, scopes, claims: { sub } };
}

describe("Security Audit Pass 150 Regressions", () => {
  describe("Subsystem B: Progress validation & manifest cache identity", () => {
    it("B8-L1: validates progress numbers, sanitizes/caps messages, and redacts thrown secrets", async () => {
      const reported: { progress: number; total?: number | undefined; message?: string | undefined }[] = [];
      const spy = vi.spyOn(progressFactory, "create").mockReturnValue({
        report: (progress: number, total?: number, message?: string) => {
          reported.push({ progress, total, message });
        },
        complete: () => undefined,
        fail: () => undefined,
      } as never);

      try {
        const fn = createReportProgressBinding("tok-1");
        expect(await fn(Number.NaN)).toEqual({
          success: false,
          error: "progress must be a finite number",
        });
        expect(await fn(10, Number.POSITIVE_INFINITY)).toEqual({
          success: false,
          error: "total must be a finite number",
        });

        const longMsg = `\x1b[31mhi\x1b[0m\n${"x".repeat(1200)}`;
        const ok = await fn(5, 10, longMsg);
        expect(ok).toEqual({ success: true });
        expect(reported[0]?.message).not.toContain("\x1b");
        expect(reported[0]?.message?.endsWith("...[TRUNCATED]")).toBe(true);
        expect((reported[0]?.message ?? "").length).toBeLessThanOrEqual(1024 + 14);

        spy.mockImplementationOnce(() => {
          throw new Error("Bearer topsecret.jwt.token");
        });
        const fail = await fn(1);
        expect(fail.success).toBe(false);
        expect(fail.error).not.toContain("topsecret.jwt.token");
        expect(fail.error).toContain("[REDACTED]");
      } finally {
        spy.mockRestore();
      }
    });

    it("B8-L2: invalidates cached manifest when topLevel async functions change", async () => {
      const sandbox = CodeModeSandbox.create({ timeoutMs: 5000 });
      try {
        const sharedCore = { ping: async () => Promise.resolve("ok") };
        const res1 = await sandbox.execute("return await mysql.topAlpha();", {
          core: sharedCore,
          topAlpha: async () => Promise.resolve(1),
        });
        const res2 = await sandbox.execute(
          "return { beta: await mysql.topBeta(), alphaType: typeof mysql.topAlpha };",
          {
            core: sharedCore,
            topBeta: async () => Promise.resolve(2),
          },
        );
        expect(res1.success).toBe(true);
        expect(res1.result).toBe(1);
        expect(res2.success).toBe(true);
        expect(res2.result).toEqual({ beta: 2, alphaType: "undefined" });
      } finally {
        sandbox.dispose();
      }
    });
  });

  describe("Subsystem D & A: Pooled SQL state, resource scopes, HTTP /metrics, and tool scope gaps", () => {
    it("D8-M1/C8-H1: blocks HANDLER, INTO @var, :=, and advisory locks on pooled/WHERE/readonly paths", () => {
      expect(() => validateSqlSafety("HANDLER users OPEN", false)).toThrow();
      expect(() => validateSqlSafety("SELECT id INTO @stolen FROM users", false)).toThrow();
      expect(() => validateSqlSafety("SELECT (@pwn := id) FROM users", false)).toThrow();
      expect(() => validateSqlSafety("SELECT GET_LOCK('adm', 1)", false)).toThrow();
      expect(() => validateSqlSafety("SELECT RELEASE_ALL_LOCKS()", false)).toThrow();
      expect(() => validateSqlSafety("SET @a := 1; SELECT id INTO @b FROM t", false, { isStoredBody: true })).not.toThrow();

      expect(() => validateWhereClause("(@x := 1) = 1")).toThrow();
      expect(() => validateWhereClause("RELEASE_ALL_LOCKS() = 1")).toThrow();

      expect(isReadOnlyMysqlStatement("SELECT id INTO @x FROM users")).toBe(false);
      expect(isReadOnlyMysqlStatement("SELECT (@x := 1)")).toBe(false);
      expect(isReadOnlyMysqlStatement("SELECT GET_LOCK('k', 0)")).toBe(false);
    });

    it("D8-L1/D8-L2: normalizes uppercase resource URIs, enforces read on help, and marks schema/health private", () => {
      expect(authorizeResourceScope(["read"], "MYSQL://AUDIT").allowed).toBe(false);
      expect(authorizeResourceScope(["admin"], "MYSQL://AUDIT").allowed).toBe(true);
      expect(authorizeResourceScope(["read", "db:app"], "MYSQL://METRICS").allowed).toBe(false);
      expect(authorizeResourceScope(["read", "table:app:Users"], "MYSQL://TABLE/Users", "app").allowed).toBe(true);
      expect(authorizeResourceScope(["read", "table:app:Users"], "MYSQL://TABLE/Secrets", "app").allowed).toBe(false);
      expect(authorizeResourceScope(["read", "db:app"], "MYSQL://HELP/core").allowed).toBe(true);
      expect(authorizeResourceScope([], "mysql://help").allowed).toBe(false);

      const mockAdapter = createMockMySQLAdapter();
      expect(createSchemaResource(mockAdapter as unknown as MySQLAdapter).cacheScope).toBe("private");
      expect(createHealthResource(mockAdapter as unknown as MySQLAdapter).cacheScope).toBe("private");
    });

    it("A8-H1/A8-M2/A8-H3: restricts server-wide sys/perf/proxysql tools and fixes mysql_migration_record sql spoofing", () => {
      const restricted = ["read", "write", "db:allowed_db"];
      for (const toolName of [
        "mysql_detect_query_anomalies",
        "mysql_sys_statement_summary",
        "mysql_thread_stats",
        "proxysql_query_digest",
        "proxysql_query_rules",
      ]) {
        expect(authorizeToolCallScope(restricted, toolName, {}, "allowed_db").allowed).toBe(false);
      }

      expect(
        authorizeToolCallScope(
          ["write", "table:allowed_db:orders"],
          "mysql_migration_record",
          { version: "1.0", sql: "SELECT * FROM allowed_db.orders", database: "allowed_db" },
          "allowed_db",
        ).allowed,
      ).toBe(false);
      expect(
        authorizeToolCallScope(
          ["write", "table:allowed_db:_mcp_schema_versions"],
          "mysql_migration_record",
          { version: "1.0", sql: "CREATE TABLE x(id INT)", database: "allowed_db" },
          "allowed_db",
        ).allowed,
      ).toBe(true);
    });

    it("A8-H2/A8-M1: filters mysql_detect_bloat_risk and mysql_index_recommendation under restricted scopes", async () => {
      const mockAdapter = createMockMySQLAdapter();
      mockAdapter.executeReadQuery.mockImplementation(async (sql: string) => {
        if (sql.includes("information_schema.TABLES") && sql.includes("TABLE_NAME = ?")) {
          return { rows: [{ TABLE_SCHEMA: "secret_db", TABLE_NAME: "secrets" }] };
        }
        if (sql.includes("FROM information_schema.TABLES")) {
          return {
            rows: [
              { db_schema: "allowed_db", table_name: "orders", engine: "InnoDB", row_count: 10, data_bytes: 1024, index_bytes: 0, free_bytes: 100 },
              { db_schema: "secret_db", table_name: "secrets", engine: "InnoDB", row_count: 10, data_bytes: 1024, index_bytes: 0, free_bytes: 100 },
            ],
          };
        }
        if (sql.includes("SELECT DATABASE()")) {
          return { rows: [{ db: "allowed_db" }] };
        }
        if (sql.includes("information_schema.STATISTICS")) {
          return {
            rows: [
              { TABLE_NAME: "orders", INDEX_NAME: "PRIMARY", NON_UNIQUE: 0, COLUMN_NAME: "id", INDEX_TYPE: "BTREE" },
              { TABLE_NAME: "secrets", INDEX_NAME: "PRIMARY", NON_UNIQUE: 0, COLUMN_NAME: "id", INDEX_TYPE: "BTREE" },
            ],
          };
        }
        if (sql.includes("information_schema.COLUMNS")) {
          return {
            rows: [
              { TABLE_NAME: "orders", COLUMN_NAME: "user_id" },
              { TABLE_NAME: "secrets", COLUMN_NAME: "api_key_id" },
            ],
          };
        }
        return { rows: [] };
      });

      const bloatTool = createDetectBloatRiskTool(mockAdapter as unknown as MySQLAdapter);
      await runWithAuthContext(authCtx(["read", "table:allowed_db:orders"]), async () => {
        const res = (await bloatTool.handler({}, createMockRequestContext())) as {
          success: boolean;
          data?: { tables: { schema: string; tableName: string }[] };
        };
        expect(res.success).toBe(true);
        expect(res.data?.tables.map((t) => `${t.schema}.${t.tableName}`)).toEqual(["allowed_db.orders"]);

        const denied = (await bloatTool.handler({ table: "secrets" }, createMockRequestContext())) as {
          success: boolean;
        };
        expect(denied.success).toBe(false);
      });

      const idxTool = createIndexRecommendationTool(mockAdapter as unknown as MySQLAdapter);
      await runWithAuthContext(authCtx(["read", "table:allowed_db:orders"]), async () => {
        const res = (await idxTool.handler({}, createMockRequestContext())) as {
          success: boolean;
          data?: { findings: { table: string }[] };
        };
        expect(res.success).toBe(true);
        expect(res.data?.findings.every((f) => f.table === "orders")).toBe(true);
      });
    });

    it("A8-L1: HTTP /metrics enforces OAuth read + unrestricted resource scope", async () => {
      const transport = new HttpTransport({ port: 0, host: "127.0.0.1", metricsExport: "prometheus" });
      const dispatcher = transport as unknown as {
        dispatchEndpoint: (
          req: IncomingMessage,
          res: ServerResponse,
          pathname: string,
          authContext?: AuthenticatedContext,
        ) => Promise<void>;
      };

      const makeMockRes = (): { statusCode: number; body: string; res: ServerResponse } => {
        const state = { statusCode: 0, body: "" };
        const res = {
          writeHead: (status: number) => {
            state.statusCode = status;
          },
          end: (chunk?: string) => {
            if (typeof chunk === "string") state.body += chunk;
          },
        } as unknown as ServerResponse;
        return Object.assign(state, { res });
      };

      const restrictedRes = makeMockRes();
      await dispatcher.dispatchEndpoint(
        { method: "GET" } as IncomingMessage,
        restrictedRes.res,
        "/metrics",
        authCtx(["read", "db:app_db"]),
      );
      expect(restrictedRes.statusCode).toBe(403);

      const allowedRes = makeMockRes();
      await dispatcher.dispatchEndpoint(
        { method: "GET" } as IncomingMessage,
        allowedRes.res,
        "/metrics",
        authCtx(["read"]),
      );
      expect(allowedRes.statusCode).toBe(200);
    });
  });

  describe("Subsystem C: URL/KV/SQL redaction, WHERE wrapping, deep control stripping, and warnings", () => {
    it("C8-H2/H3: redacts numeric password before /@ in DB URLs, quoted/bracket KV secrets, and PASSWORD() calls", () => {
      expect(redactInlineSecrets("mysql://admin:12345/@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:12345/?a=1@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("https://admin:12345/@db.internal:8443/app")).toBe(
        "https://admin:[REDACTED]@db.internal:8443/app",
      );
      expect(redactInlineSecrets("https://api.example.com:8443/users?email=alice@example.com")).toBe(
        "https://api.example.com:8443/users?email=alice@example.com",
      );
      expect(redactInlineSecrets("https://example.com:8443/@alice")).toBe("https://example.com:8443/@alice");

      expect(redactInlineSecrets('["password=MySecret123"]')).toBe('["password=[REDACTED]"]');
      expect(redactInlineSecrets('"password=MySecret123"')).toBe('"password=[REDACTED]"');
      expect(redactInlineSecrets("password = PASSWORD('MySecret123')")).not.toContain("MySecret123");
      expect(redactSqlCredentials("SET PASSWORD = SHA2('TopSecret!', 256)")).not.toContain("TopSecret!");
    });

    it("C8-M4/M5/M6/L7: wraps WHERE clauses, strips deep control chars, and sanitizes warnings/migration/table-stats", async () => {
      expect(whereClause("a = 1 OR b = 2")).toBe("WHERE (a = 1 OR b = 2)");

      const mockAdapter = createMockMySQLAdapter();
      const queries: string[] = [];
      mockAdapter.executeReadQuery.mockImplementation(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("JSON_TABLE")) {
          throw new Error("\x1b[31mbad\x1b[0m\r\nwarning");
        }
        return { rows: [] };
      });

      const jsonStats = createJsonStatsTool(mockAdapter as unknown as MySQLAdapter);
      const statsRes = (await jsonStats.handler(
        { table: "t", column: "doc", where: "a = 1 OR b = 2" },
        createMockRequestContext(),
      )) as { data?: { warnings?: string[] } };
      expect(queries.some((q) => q.includes("WHERE (a = 1 OR b = 2)"))).toBe(true);
      expect(statsRes.data?.warnings?.[0]).not.toContain("\x1b");
      expect(statsRes.data?.warnings?.[0]).not.toContain("\n");

      const jsonNorm = createJsonNormalizeTool(mockAdapter as unknown as MySQLAdapter);
      await jsonNorm.handler(
        { table: "t", column: "doc", where: "id = 1 OR id = 2" },
        createMockRequestContext(),
      );
      expect(queries.some((q) => q.includes("WHERE (id = 1 OR id = 2)"))).toBe(true);

      let deep: unknown = "\x1b[31mleaf\x1b[0m\x07";
      for (let i = 0; i < 15; i++) deep = { next: deep };
      const cleanedDeep = JSON.stringify(stripControlCharsDeep(deep));
      expect(cleanedDeep).not.toContain("\x1b");
      expect(cleanedDeep).not.toContain("\u0007");
      expect(stripControlCharsDeep("\x1b[32mtext\x1b[0m", 14)).toBe("text");
      const objKeyCleaned = stripControlCharsDeep({ ["bad\u2028key"]: "ok" }) as Record<string, unknown>;
      expect(Object.keys(objKeyCleaned)[0]).not.toContain("\u2028");

      const warnings: string[] = [];
      const badAdapter = createMockMySQLAdapter();
      badAdapter.executeReadQuery.mockRejectedValueOnce(new Error("\x1b[31mfk err\x1b[0m\nline2"));
      await detectMissingFkIndexes(badAdapter as unknown as MySQLAdapter, new Map(), "tbl", warnings);
      expect(warnings[0]).not.toContain("\x1b");
      expect(warnings[0]).not.toContain("\n");

      const migErr = makeMigrationResponse({
        success: false as const,
        error: "\x1b[31mfail 100%\x1b[0m\nbad",
        code: "ERR",
        category: "query",
        recoverable: false,
      });
      expect(migErr.error).not.toContain("\x1b");
      expect(migErr.error).not.toContain("\n");
      expect(migErr.error).toContain("100%%");

      const tableStats = createTableStatsTool(mockAdapter as unknown as MySQLAdapter);
      const nf = (await tableStats.handler({ table: "missing%tbl" }, createMockRequestContext())) as {
        error: string;
        metrics?: { tokenEstimate?: number };
      };
      expect(nf.error).toContain("missing%%tbl");
      expect(typeof nf.metrics?.tokenEstimate).toBe("number");
    });
  });
});
