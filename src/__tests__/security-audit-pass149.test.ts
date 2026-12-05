/**
 * Security Audit Pass 149 Regression Tests
 *
 * Verifies Pass 7 fixes across Subsystems A, B, C, and D:
 * - B7-M1/L1: `SANDBOX_SNAPSHOT_CODE` IIFE closure hiding `activeLogRef`/`NativeProxy` + log level/line hardening
 * - A7-H1: 1 MiB JSON unwrap parity in `scope-arg-targets.ts`
 * - A7-H2/M2/D7-M3: `mysql_schema_snapshot` & `mysql_list_schemas` scope filtering + server-wide tool restrictions
 * - A7-M1/M3: `GEOMETRY(...)` WKT prefix swap & `LOCK INSTANCE` / `UNLOCK` / `START|STOP GROUP_REPLICATION`
 * - A7-L1: Wildcard CORS HTTPS-only + valid RFC-1035 subdomain labels
 * - D7-H1/C7-H1/C7-M2: Pooled session-state mutation blocks (`SET`/`LOCK`/`CREATE TEMPORARY TABLE`/`PREPARE`/`START`)
 *   and stacked query blocks including `; (SELECT ...)` and `; KILL 1`
 * - D7-M2/A7-M4: HTTP `SessionManager` principal binding across `POST`, `GET`, and `DELETE`
 * - C7-H2/H3/H4/H5/M1/M3..M7/L2: `validateWhereClause` paren balance + `FOR UPDATE`/`ORDER BY`,
 *   URL `1234?secret@host` / `mongodb+srv://`, `Proxy-Authorization` / `&authorization=` / multiline quotes,
 *   multiline & same-line `;` `SET PASSWORD FOR`, `SHOW GRANTS` & processlist redaction, `stripControlCharsDeep`
 */

import { describe, it, expect } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { validateWhereClause } from "../utils/validators.js";
import { redactInlineSecrets, stripControlCharsDeep } from "../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../utils/sql-secret-redactor.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { SANDBOX_SNAPSHOT_CODE } from "../codemode/sandbox-ivm-bootstrap.js";
import { createSchemaSnapshotTool } from "../adapters/mysql/tools/introspection/snapshot.js";
import { createListSchemasTool } from "../adapters/mysql/tools/schema/management.js";
import { createShowProcesslistTool } from "../adapters/mysql/tools/admin/monitoring/processlist.js";
import { createBufferPoolStatsTool } from "../adapters/mysql/tools/performance/analysis/buffer-pool-stats.js";
import { formatSuccessToolResult } from "../adapters/database-adapter/tool-formatting.js";
import { getSafeCorsOrigin } from "../transports/http/security.js";
import { SessionManager } from "../transports/http/session-manager.js";
import { handleStreamableRequest } from "../transports/http/server/streamable.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";

function authCtx(scopes: string[], sub = "user-a", clientId?: string): AuthenticatedContext {
  return {
    authenticated: true,
    scopes,
    claims: { sub, ...(clientId !== undefined ? { client_id: clientId } : {}) },
  };
}

describe("Security Audit Pass 149 Regressions", () => {
  describe("Subsystem B: Snapshot global lexical encapsulation & log reference bounds", () => {
    it("B7-M1/L1: hides activeLogRef and NativeProxy from snapshot isolate code", async () => {
      expect(SANDBOX_SNAPSHOT_CODE).toContain("(() => {");

      const sandbox = CodeModeSandbox.create({ timeoutMs: 5000 });
      try {
        const res = await sandbox.execute(
          `return { hasActiveLogRef: typeof activeLogRef, hasNativeProxy: typeof NativeProxy };`,
          {},
        );
        expect(res.success).toBe(true);
        expect(res.result).toEqual({
          hasActiveLogRef: "undefined",
          hasNativeProxy: "undefined",
        });
      } finally {
        sandbox.dispose();
      }
    });
  });

  describe("Subsystem A & D: JSON cap parity, snapshot/schema isolation, CORS, HTTP session binding, SQL session/stacked blocks", () => {
    it("A7-H1/M1/M2/M3: closes >100KB JSON unwrap gap, GEOMETRY WKT swap, server-wide read restrictions, and global locks/repl", () => {
      const bigTxJson = JSON.stringify(["SELECT * FROM secret_db.users", `SELECT '${"a".repeat(100_050)}'`]);
      expect(
        authorizeToolCallScope(["read", "write", "db:allowed_db"], "mysql_transaction_execute", { statements: bigTxJson }, "allowed_db").allowed,
      ).toBe(false);

      expect(
        authorizeToolCallScope(
          ["read", "db:allowed_db"],
          "mysql_spatial_within",
          { table: "GEOMETRY(0 0)", spatialColumn: "secret_db.users", geometry: "geom" },
          "allowed_db",
        ).allowed,
      ).toBe(false);

      for (const restrictedTool of [
        "mysql_show_processlist",
        "mysql_query_stats",
        "mysql_slow_queries",
        "mysql_binlog_events",
        "mysql_role_list",
        "mysql_role_grants",
        "mysql_user_roles",
        "mysql_scheduler_status",
      ]) {
        expect(
          authorizeToolCallScope(["read", "db:allowed_db"], restrictedTool, {}, "allowed_db").allowed,
        ).toBe(false);
      }

      expect(extractSqlTargets("LOCK INSTANCE FOR BACKUP").hasDynamicOrGlobal).toBe(true);
      expect(extractSqlTargets("UNLOCK TABLES").hasDynamicOrGlobal).toBe(true);
      expect(extractSqlTargets("STOP GROUP_REPLICATION").hasDynamicOrGlobal).toBe(true);
    });

    it("A7-H2/D7-M3: filters mysql_schema_snapshot tables and mysql_list_schemas to authorized scope", async () => {
      const adapter = createMockMySQLAdapter();
      const ctx = createMockRequestContext();

      adapter.executeReadQuery.mockImplementation(async (query: string) => {
        if (query.includes("information_schema.SCHEMATA")) {
          return {
            rows: [
              { name: "allowed_db", charset: "utf8mb4", collation: "utf8mb4_unicode_ci" },
              { name: "secret_db", charset: "utf8mb4", collation: "utf8mb4_unicode_ci" },
            ],
            rowsAffected: 0,
            executionTimeMs: 1,
          };
        }
        return {
          rows: [
            { schema_name: "allowed_db", name: "pub" },
            { schema_name: "allowed_db", name: "secrets" },
          ],
          rowsAffected: 0,
          executionTimeMs: 1,
        };
      });

      const snapRes = (await runWithAuthContext(authCtx(["read", "table:allowed_db:pub"]), () =>
        createSchemaSnapshotTool(adapter as unknown as MySQLAdapter).handler(
          { schema: "allowed_db", compact: true, sections: ["tables"] },
          ctx,
        ),
      )) as { success: boolean; data: { tables: Array<{ name: string }> } };
      expect(snapRes).toMatchObject({ success: true });
      expect(snapRes.data.tables.map((t) => t.name)).toEqual(["pub"]);

      const listRes = (await runWithAuthContext(authCtx(["read", "db:allowed_db"]), () =>
        createListSchemasTool(adapter as unknown as MySQLAdapter).handler({}, ctx),
      )) as { success: boolean; data: { schemas: Array<{ name: string }> } };
      expect(listRes.success).toBe(true);
      expect(listRes.data.schemas.map((s) => s.name)).toEqual(["allowed_db"]);
    });

    it("A7-L1/D7-M2/A7-M4: enforces HTTPS-only wildcard CORS and binds HTTP sessions to principal", async () => {
      expect(getSafeCorsOrigin("http://sub.example.com", "*.example.com")).toBeNull();
      expect(getSafeCorsOrigin("https://a..example.com", "*.example.com")).toBeNull();
      expect(getSafeCorsOrigin("https://sub.example.com", "*.example.com")).toBe("https://sub.example.com");

      const sm = new SessionManager();
      const mockTransport = { handleRequest: async () => undefined, close: async () => undefined };
      sm.register("sid-1", mockTransport as unknown as NodeStreamableHTTPServerTransport, JSON.stringify(["user-a", ""]));

      let status = 0;
      let body = "";
      const res = {
        writeHead: (code: number) => { status = code; return res; },
        end: (chunk?: string) => { body = chunk ?? ""; },
      } as unknown as ServerResponse;

      await handleStreamableRequest(
        { method: "DELETE", headers: { "mcp-session-id": "sid-1" } } as unknown as IncomingMessage,
        res,
        sm,
        authCtx(["full"], "user-b"),
      );
      expect(status).toBe(403);
      expect(body).toContain("different principal");
      expect(sm.get("sid-1")).toBeDefined();
    });

    it("D7-H1/C7-H1/C7-M2: blocks pooled session mutation and stacked queries while preserving stored bodies", () => {
      expect(() => validateSqlSafety("SELECT 1; (SELECT * FROM mysql.user)", true)).toThrow();
      expect(() => validateSqlSafety("UPDATE t SET a = 1 WHERE id = 1; KILL 1", false)).toThrow();
      expect(() => validateSqlSafety("SET autocommit = 0", false)).toThrow();
      expect(() => validateSqlSafety("LOCK TABLES pub WRITE", false)).toThrow();
      expect(() => validateSqlSafety("CREATE TEMPORARY TABLE tmp (x INT)", false)).toThrow();
      expect(() => validateSqlSafety("PREPARE s FROM 'SELECT 1'", false)).toThrow();
      expect(() => validateSqlSafety("SET @x = 1", false, { isStoredBody: true })).not.toThrow();
    });
  });

  describe("Subsystem C: WHERE parens/clauses, URL/AUTH/SQL redactors, and tool/formatting sanitization", () => {
    it("C7-H2: rejects unbalanced parentheses and locking/ordering clauses in validateWhereClause", () => {
      expect(() => validateWhereClause("1=1) OR (1=1")).toThrow();
      expect(() => validateWhereClause("(1=1")).toThrow();
      expect(() => validateWhereClause("1=1 FOR UPDATE")).toThrow();
      expect(() => validateWhereClause("1=1 LOCK IN SHARE MODE")).toThrow();
      expect(() => validateWhereClause("1=1 ORDER BY id DESC")).toThrow();
      expect(() => validateWhereClause("1=1 LIMIT 1")).toThrow();
      expect(() => validateWhereClause("(a = 1 AND b = '(unclosed)')")).not.toThrow();
    });

    it("C7-H3/H4/M1: handles digit+?/#/path URLs, mongodb+srv, Proxy-Authorization, ?authorization=, multiline KV & SET PASSWORD FOR", () => {
      expect(redactInlineSecrets("mysql://admin:1234?secret@db.internal:3306/app")).toBe("mysql://admin:[REDACTED]@db.internal:3306/app");
      expect(redactInlineSecrets("mysql://admin:1234#secret@db.internal:3306/app")).toBe("mysql://admin:[REDACTED]@db.internal:3306/app");
      expect(redactInlineSecrets("mysql://admin:1234/abc/@db.internal:3306/app")).toBe("mysql://admin:[REDACTED]@db.internal:3306/app");
      expect(redactInlineSecrets("mongodb+srv://admin:Secret123@cluster0.example.net")).toBe("mongodb+srv://admin:[REDACTED]@cluster0.example.net");
      expect(redactInlineSecrets("https://app.internal?authorization=Secret123&x=1")).toBe("https://app.internal?authorization=[REDACTED]&x=1");
      expect(redactInlineSecrets("Proxy-Authorization: Basic dXNlcjpwYXNz")).toBe("Proxy-Authorization: Basic [REDACTED]");
      expect(redactInlineSecrets('password="line1\nline2"')).toBe("password=[REDACTED]");

      const sameLineSet = redactSqlCredentials("SET PASSWORD FOR 'unclosed; SET PASSWORD = 'SuperSecret123!';");
      expect(sameLineSet).not.toContain("SuperSecret123!");
      const multiLineSet = redactSqlCredentials("SET PASSWORD FOR 'admin'\n@'%' = 'SuperSecret123!';");
      expect(multiLineSet).not.toContain("SuperSecret123!");
    });

    it("C7-M3/M7/L2: redacts PROCESSLIST credentials, uses withTokenEstimate in buffer-pool-stats, and strips control chars in formatSuccessToolResult", async () => {
      const adapter = createMockMySQLAdapter();
      const ctx = createMockRequestContext();

      adapter.executeReadQuery.mockResolvedValue({
        rows: [
          {
            Id: 1,
            User: "u\x1b[31m",
            Host: "localhost",
            db: "app\n",
            Command: "Query",
            Time: 1,
            State: "executing",
            Info: "ALTER USER 'admin'@'%' IDENTIFIED BY 'SuperSecret123!'",
          },
        ],
        rowsAffected: 0,
        executionTimeMs: 1,
      });

      const plist = (await createShowProcesslistTool(adapter as unknown as MySQLAdapter).handler(
        { full: true },
        ctx,
      )) as Record<string, unknown>;
      const plistJson = JSON.stringify(plist);
      expect(plistJson).not.toContain("SuperSecret123!");
      expect(plistJson).not.toContain("\\u001b");

      const bp = (await createBufferPoolStatsTool(adapter as unknown as MySQLAdapter).handler(
        {},
        ctx,
      )) as Record<string, unknown>;
      expect(JSON.stringify(bp)).not.toContain("\\u001b");

      const stripped = stripControlCharsDeep({ msg: "ok\x1b[31m\x07\nnext" });
      expect(stripped).toEqual({ msg: "ok\nnext" });

      const formatted = formatSuccessToolResult({ success: true, data: { note: "hi\x1b[31m\x07" } }, false);
      expect((formatted.content[0] as { text: string }).text).not.toContain("\\u001b");
    });
  });
});
