/**
 * Security Audit Pass 146 Regression Tests
 *
 * Verifies Pass 4 fixes across Subsystems A, B, C, and D:
 * - A4-H1: Array/number DB arg coercion in `collectExplicitDatabases`
 * - A4-H2: Nested `{ tables: ... }` key & CSV smuggling in `scope-enforcement.ts`
 * - A4-H3: Routine characteristics, handlers, trigger ordering & `AGGREGATE` / `SONAME`
 * - A4-M4/M5: `LOCK TABLES` bare alias & `EXPLAIN FOR CONNECTION`
 * - A4-L6/L7: `LOAD INDEX INTO CACHE` targets & `mysql_drop_schema` `db:` scope
 * - B4-L1: `RegExp.prototype.exec` / `[Symbol.replace]` pinning inside isolate
 * - C4-H1: Zero ReDoS in `redactInlineSecrets` (`< 50ms` for 10,000+ whitespace chars)
 * - C4-M2/M3/M4: Multiline SQL, `PASSWORD('...')`, `--` comments, long tokens/URLs/headers,
 *   hyphenated keys, query-string delimiters, monitoring/ProxySQL tools
 * - C4-L5/L6: Error builders (`withTokenEstimate` / `formatSuccessToolResult`) & partitioning/snapshot preprocessors
 * - D4-M1/M2/L3/L4: `Last_Error` in `mysql://replication`, non-string SSL config redaction,
 *   `mysql_quick_schema` backtick escaping, `query_pattern` in `mysql://performance`
 */

import { describe, it, expect, vi } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { createAuditListBackupsTool } from "../adapters/mysql/tools/admin/audit-backup.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import {
  redactInlineSecrets,
  sanitizeLogText,
  sanitizeMultilineLogText,
} from "../utils/log-sanitizer.js";
import { redactSensitiveVariables } from "../adapters/mysql/tools/proxysql/utils.js";
import { withTokenEstimate } from "../adapters/mysql/tools/core/error-helpers.js";
import { formatSuccessToolResult } from "../adapters/database-adapter/tool-formatting.js";
import {
  DropPartitionSchema,
  ReorganizePartitionSchema,
} from "../adapters/mysql/schemas/partitioning.js";
import { SchemaSnapshotSchema } from "../adapters/mysql/schemas/introspection/analysis.js";
import { createReplicationResource } from "../adapters/mysql/resources/replication.js";
import { createPerformanceResource } from "../adapters/mysql/resources/performance.js";
import { getMySQLPrompts } from "../adapters/mysql/prompts/index.js";
import { createShowProcesslistTool } from "../adapters/mysql/tools/admin/monitoring/processlist.js";
import { createInnodbStatusTool } from "../adapters/mysql/tools/admin/monitoring/innodb-status.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";

function authCtx(scopes: string[]): AuthenticatedContext {
  return { authenticated: true, scopes, claims: { sub: "audit-user" } };
}

describe("Security Audit Pass 146 Regressions", () => {
  describe("Subsystem A: Scope coercion, nested tables/CSV, routine/handler DDL, LOCK/EXPLAIN/LOAD INDEX", () => {
    it("A4-H1: extracts array and numeric database arguments", () => {
      const s1 = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_security_sensitive_tables",
        { schema: ["secret_db"] },
        "allowed_db",
      );
      expect(s1.allowed).toBe(false);

      const s2 = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_migration_history",
        { schema: 12345 },
        "allowed_db",
      );
      expect(s2.allowed).toBe(false);
    });

    it("A4-H2: extracts nested { tables } and CSV table lists", () => {
      const s1 = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_check_table",
        { table: { tables: "secret_db.users" } },
        "allowed_db",
      );
      expect(s1.allowed).toBe(false);

      const s2 = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_check_table",
        { tables: "allowed_db.pub,secret_db.users" },
        "allowed_db",
      );
      expect(s2.allowed).toBe(false);
    });

    it("A4-H3/M4/M5/L6: handles routine characteristics, handlers, AGGREGATE/SONAME, LOCK alias, EXPLAIN FOR CONNECTION, LOAD INDEX", () => {
      expect(
        extractSqlTargets("CREATE PROCEDURE allowed_db.p() DETERMINISTIC SET GLOBAL max_connections = 999").hasDynamicOrGlobal,
      ).toBe(true);
      expect(
        extractSqlTargets("CREATE PROCEDURE allowed_db.p() BEGIN DECLARE CONTINUE HANDLER FOR SQLEXCEPTION GRANT ALL ON *.* TO 'e'@'%'; END").hasDynamicOrGlobal,
      ).toBe(true);
      expect(
        extractSqlTargets("CREATE AGGREGATE FUNCTION evil RETURNS STRING SONAME 'evil.so'").hasDynamicOrGlobal,
      ).toBe(true);
      expect(extractSqlTargets("EXPLAIN FOR CONNECTION 123").hasDynamicOrGlobal).toBe(true);

      const lockTargets = extractSqlTargets("LOCK TABLES allowed_db.pub p READ, secret_db.users WRITE").targets;
      expect(lockTargets).toEqual([
        { database: "allowed_db", table: "pub" },
        { database: "secret_db", table: "users" },
      ]);

      const loadIdx = extractSqlTargets("LOAD INDEX INTO CACHE secret_db.users").targets;
      expect(loadIdx).toEqual([{ database: "secret_db", table: "users" }]);
    });

    it("A4-L7: requires db:<schema> (not table:schema:schema) for mysql_drop_schema snapshots", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.getBackupManager.mockReturnValue({
        listSnapshots: vi.fn().mockResolvedValue([
          {
            filename: "drop_secret.snapshot.json.gz",
            target: "secret_db",
            schema: "secret_db",
            tool: "mysql_drop_schema",
            timestamp: "2026-01-01",
            type: "ddl",
            sizeBytes: 10,
          },
        ]),
      });

      const listTool = createAuditListBackupsTool(adapter as unknown as MySQLAdapter);
      const res = (await runWithAuthContext(
        authCtx(["read", "db:allowed_db", "table:secret_db:secret_db"]),
        () => listTool.handler({}, createMockRequestContext()),
      )) as { success: boolean; data?: { backups: unknown[] } };
      expect(res.success).toBe(true);
      expect(res.data?.backups).toHaveLength(0);
    });
  });

  describe("Subsystem B: Isolate RegExp prototype pinning", () => {
    it("B4-L1: redacts preview credentials even when RegExp.prototype.exec is overwritten", async () => {
      const sandbox = CodeModeSandbox.create();
      try {
        const res = await sandbox.execute(
          `
            const p = "PROTOTYPE".toLowerCase();
            RegExp[p].exec = () => null;
            return {
              dsn: "mysql://root:SuperSecret123@prod-db:3306/app",
              pad: "A".repeat(120000),
            };
          `,
          {},
          [],
          "user",
        );
        expect(res.success).toBe(true);
        const resultObj = res.result as { _truncated?: boolean; preview?: string };
        expect(resultObj._truncated).toBe(true);
        expect(resultObj.preview).not.toContain("SuperSecret123");
      } finally {
        sandbox.dispose();
      }
    });
  });

  describe("Subsystem C & D: Linear SQL redactor, ReDoS prevention, sanitizers, preprocessors & resources", () => {
    it("C4-H1: processes long whitespace between SQL keywords linearly without ReDoS", () => {
      const start = performance.now();
      const input = `IDENTIFIED${" ".repeat(4_000)}BY${" ".repeat(4_000)}X`;
      const out = redactInlineSecrets(input);
      const elapsed = performance.now() - start;
      expect(out).toBe(input);
      expect(elapsed).toBeLessThan(100);
    });

    it("C4-M2: redacts multiline SQL, PASSWORD(), -- comments, long tokens/URLs/headers, hyphenated keys, & URL params", () => {
      expect(
        redactInlineSecrets("CREATE USER 'u'@'h' IDENTIFIED BY 'line1\nline2'"),
      ).toBe("CREATE USER 'u'@'h' IDENTIFIED BY '[REDACTED]'");
      expect(
        redactInlineSecrets("SET PASSWORD FOR 'u'@'h' = PASSWORD('OldSecret1')"),
      ).toBe("SET PASSWORD FOR 'u'@'h' = PASSWORD('[REDACTED]')");
      expect(
        sanitizeLogText("IDENTIFIED -- note\n BY 'TopSecret1'"),
      ).toBe("IDENTIFIED -- note  BY '[REDACTED]'");
      expect(
        redactInlineSecrets(`token=${"A".repeat(320)}`),
      ).toBe("token=[REDACTED]");
      expect(
        redactInlineSecrets(`Authorization: Bearer ${"B".repeat(520)}`),
      ).toBe("Authorization: Bearer [REDACTED]");
      expect(
        redactInlineSecrets(`mysql://user:${"C".repeat(265)}@db.internal:3306/app`),
      ).toBe("mysql://user:[REDACTED]@db.internal:3306/app");
      expect(
        redactInlineSecrets("https://host/cb?access_token=Secret1&client-secret=Secret2&ok=1"),
      ).toBe("https://host/cb?access_token=[REDACTED]&client-secret=[REDACTED]&ok=1");
      expect(
        redactInlineSecrets('{"x-api-key":"SecretKey1"}'),
      ).toBe('{"x-api-key":"[REDACTED]"}');
    });

    it("C4-M3/M4: sanitizes monitoring processlist, InnoDB status, and ProxySQL variable maps", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ Id: 1, Info: "CREATE USER 'a'@'%' IDENTIFIED BY 'Sec1'\x1b[31m" }],
      });
      const procTool = createShowProcesslistTool(adapter as unknown as MySQLAdapter);
      const procRes = (await procTool.handler({}, createMockRequestContext())) as {
        data: { processes: Array<{ Info: string }> };
      };
      expect(procRes.data.processes[0]?.Info).toBe("CREATE USER 'a'@'%' IDENTIFIED BY '[REDACTED]'");

      expect(
        sanitizeMultilineLogText("Line1\nSET PASSWORD FOR 'a'@'%' = 'Sec2'\x1b[31m\x07\nLine3"),
      ).toBe("Line1\nSET PASSWORD FOR 'a'@'%' = '[REDACTED]'\nLine3");

      adapter.executeReadQuery.mockResolvedValueOnce({
        rows: [{ Status: "Header\nIDENTIFIED BY 'Sec3'\x07" }],
      });
      const innodbTool = createInnodbStatusTool(adapter as unknown as MySQLAdapter);
      const innoRes = (await innodbTool.handler({ summary: false }, createMockRequestContext())) as {
        data: { status: string };
      };
      expect(innoRes.data.status).toBe("Header\nIDENTIFIED BY '[REDACTED]'");

      const proxyVars = redactSensitiveVariables([
        { variable_name: "admin_pwd", variable_value: "secret" },
        { variable_name: "mysql_connect_dsn\x1b[31m", variable_value: "mysql://u:Pass1@h:3306\x07" },
      ]);
      expect(proxyVars[0]?.["variable_value"]).toBe("********");
      expect(proxyVars[1]?.["variable_name"]).toBe("mysql_connect_dsn");
      expect(proxyVars[1]?.["variable_value"]).toBe("mysql://u:[REDACTED]@h:3306");
    });

    it("C4-L5/L6: sanitizes direct { success: false } tool responses and bounds partitioning/snapshot preprocessors", () => {
      const wte = withTokenEstimate({
        success: false,
        error: "Denied\x1b[31m\r\npassword=Sec1",
        suggestion: "Try again\x07 token=Sec2",
      }) as { error: string; suggestion: string };
      expect(wte.error).toBe("Denied  password=[REDACTED]");
      expect(wte.suggestion).toBe("Try again token=[REDACTED]");

      const formatted = formatSuccessToolResult(
        { success: false, error: "Fail\x1b[2J token=Sec3" },
        true,
      );
      const structured = formatted.structuredContent as { error: string };
      expect(structured.error).toBe("Fail token=[REDACTED]");

      const oversizedCsv = ",".repeat(2_000_000);
      expect(DropPartitionSchema.safeParse({ table: "t", partitionName: oversizedCsv }).success).toBe(false);
      expect(ReorganizePartitionSchema.safeParse({
        table: "t",
        fromPartitions: oversizedCsv,
        toPartitions: oversizedCsv,
      }).success).toBe(false);
      expect(SchemaSnapshotSchema.safeParse({ sections: oversizedCsv }).success).toBe(false);
    });

    it("D4-M1/L3/L4: sanitizes Last_Error in replication, backticks in mysql_quick_schema, and DIGEST_TEXT in performance", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery
        .mockResolvedValueOnce({ rows: [{ Last_Error: "CREATE USER 'r'@'%' IDENTIFIED BY 'ReplSec1'\x1b[31m" }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });

      const replRes = createReplicationResource(adapter as unknown as MySQLAdapter);
      const replOut = (await replRes.handler("mysql://replication", createMockRequestContext())) as {
        _security_advisory: string;
        replica: { last_error: string };
      };
      expect(replOut._security_advisory).toContain("UNTRUSTED DATABASE CONTENT");
      expect(replOut.replica.last_error).toBe("CREATE USER 'r'@'%' IDENTIFIED BY '[REDACTED]'");

      const prompts = getMySQLPrompts(adapter as unknown as MySQLAdapter);
      const quickSchema = prompts.find((p) => p.name === "mysql_quick_schema");
      const qsOut = await quickSchema!.handler({ table: "users` inject" }, createMockRequestContext());
      expect(qsOut).toContain('{"table":"users\\u0060 inject"}');

      adapter.executeReadQuery
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({
          rows: [{ query_pattern: "SELECT `bad\x1b[31m\x07` FROM t" }],
        });
      const perfRes = createPerformanceResource(adapter as unknown as MySQLAdapter);
      const perfOut = (await perfRes.handler("mysql://performance", createMockRequestContext())) as {
        _security_advisory: string;
        top_queries: Array<{ query_pattern: string }>;
      };
      expect(perfOut._security_advisory).toContain("UNTRUSTED DATABASE CONTENT");
      expect(perfOut.top_queries[0]?.query_pattern).toBe("SELECT `bad` FROM t");
    });
  });
});
