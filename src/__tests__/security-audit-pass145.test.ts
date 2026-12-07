/**
 * Security Audit Pass 145 Regression Tests
 *
 * Verifies Pass 3 fixes across Subsystems A, B, C, and D:
 * - A-H1: alias precedence desync (`name`, `collectionName`, `coll`) in scope enforcement
 * - A-H2: non-reserved MySQL keywords (`value`, `offset`, `local`, `duplicate`) in sql-target-ddl
 * - A-M3: `mysql_audit_list_backups` and `mysql_audit_diff_backup` resource scope isolation
 * - A-M4: compound/routine/event/trigger boundary detection in `checkGlobalOrPrivilegeStmt`
 * - A-L5: SSRF validation of `token_endpoint`/`authorization_endpoint`/`registration_endpoint`
 * - B-M1: `Object.prototype.toJSON` & `String.prototype.toJSON` truncation bypass + runner byte cap
 * - B-L1: `normalizeParams` `__proto__` safety & validated data forwarding
 * - C-H1/C-H2/C-M4: SQL password variants, `KV_SECRET_RE` quotes/>300-char, `redactSensitiveVariableMap`
 * - C-M3/D-M2: C0/C1/ANSI sanitization in error formatters
 * - C-L5: `safePreprocessCsvSplit` cap & `ImportDataSchema` >1 MiB rejection
 * - D-M1: `parseToolFilter` `-all`/`-<metaGroup>` exclusion parity with `getExplicitlyExcludedTools`
 * - D-M3/D-L1: prompt argument sanitization, `mysql_performance_analysis` & `mysql_quick_query` fence/backtick safety
 * - D-L2/D-L3: `ConnectionPool` string `"ssl": "true"` normalization & processlist/locks SQL sanitization
 */

import * as http from "node:http";
import { describe, it, expect, vi } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { AuthorizationServerDiscovery } from "../auth/authorization-server-discovery.js";
import {
  createAuditDiffBackupTool,
  createAuditListBackupsTool,
} from "../adapters/mysql/tools/admin/audit-backup.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { parseIsolateResultWithBytes } from "../codemode/sandbox-ivm-runner.js";
import { normalizeParams } from "../codemode/api/params.js";
import { formatHandlerErrorResponse } from "../adapters/mysql/tools/core/error-helpers.js";
import { formatErrorToolResult } from "../adapters/database-adapter/tool-formatting.js";
import {
  redactInlineSecrets,
  redactSensitiveVariableMap,
} from "../utils/log-sanitizer.js";
import { safePreprocessCsvSplit } from "../adapters/mysql/schemas/preprocess/core.js";
import { ImportDataSchema } from "../adapters/mysql/schemas/backup.js";
import { parseToolFilter, getExplicitlyExcludedTools } from "../filtering/tool-filter.js";
import { getMySQLPrompts } from "../adapters/mysql/prompts/index.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { createProcesslistResource } from "../adapters/mysql/resources/processlist.js";
import { createLocksResource } from "../adapters/mysql/resources/locks.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";

function authCtx(scopes: string[]): AuthenticatedContext {
  return { authenticated: true, scopes, claims: { sub: "audit-user" } };
}

describe("Security Audit Pass 145 Regressions", () => {
  describe("Subsystem A: OAuth scope extraction, SQL targets, backups & discovery", () => {
    it("A-H1: checks name, collectionName, and coll alongside table/tableName", () => {
      const s1 = authorizeToolCallScope(
        ["write", "db:public_db"],
        "mysql_create_table",
        { table: "public_db.ok", name: "secret_db.pwned" },
        "public_db",
      );
      expect(s1.allowed).toBe(false);

      const s2 = authorizeToolCallScope(
        ["read", "table:public_db:allowed_tbl"],
        "mysql_doc_find",
        { schema: "public_db", table: "allowed_tbl", collectionName: "secret_tbl" },
        "public_db",
      );
      expect(s2.allowed).toBe(false);

      const s3 = authorizeToolCallScope(
        ["write", "table:public_db:allowed_tbl"],
        "mysqlsh_import_json",
        { schema: "public_db", table: "allowed_tbl", coll: "secret_tbl" },
        "public_db",
      );
      expect(s3.allowed).toBe(false);
    });

    it("A-H2: extracts non-reserved MySQL keywords value/offset/local/duplicate as targets", () => {
      expect(extractSqlTargets("SELECT * FROM value.secrets").targets).toEqual([
        { database: "value", table: "secrets" },
      ]);
      expect(extractSqlTargets("UPDATE offset.secrets SET role = 'admin'").targets).toEqual([
        { database: "offset", table: "secrets" },
      ]);
      expect(extractSqlTargets("SELECT * FROM public_db.ok JOIN offset").targets).toEqual([
        { database: "public_db", table: "ok" },
        { table: "offset" },
      ]);
      expect(extractSqlTargets("SELECT * FROM local.t, duplicate").targets).toEqual([
        { database: "local", table: "t" },
        { table: "duplicate" },
      ]);
    });

    it("A-M3: filters list_backups and enforces table scope in diff_backup", async () => {
      const adapter = createMockMySQLAdapter();
      const listSnapshots = vi.fn().mockResolvedValue([
        { filename: "a.snapshot.json.gz", target: "allowed_tbl", schema: "public_db", timestamp: "2026-01-01", type: "table", sizeBytes: 10 },
        { filename: "b.snapshot.json.gz", target: "users", schema: "secret_db", timestamp: "2026-01-01", type: "table", sizeBytes: 10 },
      ]);
      const getSnapshot = vi.fn().mockResolvedValue({
        metadata: { target: "users", schema: "secret_db", timestamp: "2026-01-01", type: "table" },
        ddl: "CREATE TABLE users (id INT)",
      });
      adapter.getBackupManager.mockReturnValue({ listSnapshots, getSnapshot });

      const listTool = createAuditListBackupsTool(adapter as unknown as MySQLAdapter);
      const listRes = await runWithAuthContext(authCtx(["read", "db:public_db"]), () =>
        listTool.handler({}, createMockRequestContext()),
      ) as { success: boolean; data?: { backups: Array<{ filename: string }> } };
      expect(listRes.success).toBe(true);
      expect(listRes.data?.backups.map((b) => b.filename)).toEqual(["a.snapshot.json.gz"]);

      const diffTool = createAuditDiffBackupTool(adapter as unknown as MySQLAdapter);
      const diffRes = await runWithAuthContext(authCtx(["read", "db:public_db"]), () =>
        diffTool.handler({ filename: "b.snapshot.json.gz" }, createMockRequestContext()),
      ) as { success: boolean; code?: string };
      expect(diffRes.success).toBe(false);
      expect(adapter.executeReadQuery).not.toHaveBeenCalled();
    });

    it("A-M4: marks SET GLOBAL/PERSIST/SHUTDOWN/KILL inside routines/triggers/events as hasDynamicOrGlobal", () => {
      expect(
        extractSqlTargets("CREATE PROCEDURE public_db.p() BEGIN SET GLOBAL read_only = 0; END").hasDynamicOrGlobal,
      ).toBe(true);
      expect(
        extractSqlTargets("CREATE EVENT public_db.e ON SCHEDULE AT NOW() DO SET GLOBAL read_only = 0").hasDynamicOrGlobal,
      ).toBe(true);
      expect(
        extractSqlTargets("CREATE PROCEDURE public_db.p2() SET GLOBAL local_infile = 1").hasDynamicOrGlobal,
      ).toBe(true);
      expect(
        extractSqlTargets("FOR EACH ROW SET GLOBAL read_only = 0").hasDynamicOrGlobal,
      ).toBe(true);
    });

    it("A-L5: validates token_endpoint and registration_endpoint against SSRF", async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: "PLACEHOLDER",
            token_endpoint: "http://169.254.169.254/latest/meta-data/",
            jwks_uri: "http://127.0.0.1:8080/jwks.json",
          }),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        const discovery = new AuthorizationServerDiscovery({
          authServerUrl: `http://127.0.0.1:${String(port)}`,
        });
        await expect(discovery.discover()).rejects.toThrow(/Failed to discover auth server/);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  });

  describe("Subsystem B: Isolate toJSON egress cap & param prototype hardening", () => {
    it("B-M1: resists Object.prototype.toJSON & String.prototype.toJSON truncation bypass and host byte cap", async () => {
      const sandbox = CodeModeSandbox.create();
      try {
        const res = await sandbox.execute(
          `
            const k = "PROTOTYPE".toLowerCase();
            Object[k].toJSON = () => "X".repeat(500000);
            String[k].toJSON = () => "Y".repeat(500000);
            return {};
          `,
          {},
          [],
          "user",
        );
        expect(res.success).toBe(true);
        expect(res.result).toMatchObject({ _truncated: true });
        expect((res.resultBytes ?? 0)).toBeLessThan(16_384);
      } finally {
        sandbox.dispose();
      }

      expect(() =>
        parseIsolateResultWithBytes(
          { __isIsolateSuccess: true, dataJson: `"${"A".repeat(25_000)}"` },
          1024,
        ),
      ).toThrow(/exceeds byte limit/);
    });

    it("B-L1: skips __proto__/constructor/prototype in normalizeParams multi-arg merging", () => {
      const payload = JSON.parse('{"__proto__":{"polluted":true},"limit":5}') as unknown;
      const normalized = normalizeParams("readQuery", ["SELECT 1", payload], "core") as Record<string, unknown>;
      expect(Object.getPrototypeOf(normalized)).toBe(Object.prototype);
      expect(normalized["limit"]).toBe(5);
      expect(normalized["polluted"]).toBeUndefined();
    });
  });

  describe("Subsystem C & D: Sanitizers, errors, preprocessors, filtering, prompts, SSL & resources", () => {
    it("C-H1/C-H2/C-M4: redacts SQL password variants, KV quotes/>300-char, and variable maps", () => {
      expect(
        redactInlineSecrets("ALTER USER 'alice'@'%' IDENTIFIED BY RANDOM PASSWORD REPLACE 'OldSecret#1'"),
      ).toBe("ALTER USER 'alice'@'%' IDENTIFIED BY RANDOM PASSWORD REPLACE '[REDACTED]'");
      expect(
        redactInlineSecrets("CREATE USER 'alice'@'%' IDENTIFIED WITH `caching_sha2_password` BY 'TopSecret#1'"),
      ).toBe("CREATE USER 'alice'@'%' IDENTIFIED WITH `caching_sha2_password` BY '[REDACTED]'");
      expect(
        redactInlineSecrets("ALTER USER 'alice'@'%' IDENTIFIED WITH 'caching_sha2_password' AS '$A$005$hash' REPLACE 'OldSecret#1'"),
      ).toBe("ALTER USER 'alice'@'%' IDENTIFIED WITH 'caching_sha2_password' AS '[REDACTED]' REPLACE '[REDACTED]'");
      expect(
        redactInlineSecrets("CREATE USER 'alice'@'%' IDENTIFIED /*c*/ BY 'TopSecret#1'"),
      ).toBe("CREATE USER 'alice'@'%' IDENTIFIED /*c*/ BY '[REDACTED]'");
      expect(
        redactInlineSecrets("CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD /*c*/ = 'ReplSecret#1'"),
      ).toBe("CHANGE REPLICATION SOURCE TO SOURCE_PASSWORD /*c*/ = '[REDACTED]'");
      expect(
        redactInlineSecrets("SET PASSWORD FOR 'alice'@'%' = 'TopSecret#1'"),
      ).toBe("SET PASSWORD FOR 'alice'@'%' = '[REDACTED]'");

      expect(redactInlineSecrets("password='abc''SuperSecretTail'")).toBe("password=[REDACTED]");
      expect(redactInlineSecrets("password='abc\\'SuperSecretTail'")).toBe("password=[REDACTED]");
      expect(redactInlineSecrets(`api_key="${"A".repeat(320)}"`)).toBe("api_key=[REDACTED]");

      const vars = redactSensitiveVariableMap({
        authentication_ldap_simple_bind_root_pwd: "ldapSecret",
        private_key_id: "keySecret",
        init_connect: "SET PASSWORD FOR 'a'@'%' = 'S3cret!'; \x1b[31mOK\x1b[0m\x07",
      });
      expect(vars["authentication_ldap_simple_bind_root_pwd"]).toBe("********");
      expect(vars["private_key_id"]).toBe("********");
      expect(vars["init_connect"]).toBe("SET PASSWORD FOR 'a'@'%' = '[REDACTED]'; OK");
    });

    it("C-M3/D-M2: strips ANSI and C0/C1 control characters from error responses", () => {
      const handlerErr = formatHandlerErrorResponse(
        new Error("Bad \x1b[31mFAKE\x1b[0m\x07\x9b password=MySecret1"),
      );
      expect(handlerErr.error).toBe("Bad FAKE password=[REDACTED]");

      const toolErr = formatErrorToolResult("Err\r\n\x1b[2J\x9b token=Abc12345", true);
      const structured = toolErr.structuredContent as { error: string };
      expect(structured.error).toBe("Err   token=[REDACTED]");
    });

    it("C-L5: bounds safePreprocessCsvSplit allocations and rejects >1 MiB ImportData JSON", () => {
      const split = safePreprocessCsvSplit(",".repeat(5000));
      expect(split.length).toBeLessThanOrEqual(1025);

      const bigJson = `[${"{},".repeat(360_000)}{}]`;
      expect(ImportDataSchema.safeParse({ table: "t", data: bigJson }).success).toBe(false);
    });

    it("D-M1: does not re-inject mysql_execute_code when excluded by -all or -metaGroup after whitelist", () => {
      for (const expr of ["starter,-all,+core", "+admin,-starter"]) {
        const cfg = parseToolFilter(expr);
        const excluded = getExplicitlyExcludedTools(cfg);
        expect(excluded.has("mysql_execute_code")).toBe(true);
        expect(cfg.enabledTools.has("mysql_execute_code")).toBe(false);
      }
    });

    it("D-M3/D-L1: sanitizes prompt arguments and neutralizes code/backtick breakouts", async () => {
      const adapter = createMockMySQLAdapter();
      const prompts = getMySQLPrompts(adapter as unknown as MySQLAdapter);
      const perf = prompts.find((p) => p.name === "mysql_performance_analysis");
      const perfOut = await perf!.handler(
        { query: "SELECT 1\n```\nINJECT\x1b[31m\x07" },
        createMockRequestContext(),
      );
      expect(perfOut).toContain("` ` ` INJECT");
      expect(perfOut.includes("\x1b")).toBe(false);
      expect(perfOut.includes("\x07")).toBe(false);

      const quickQuery = prompts.find((p) => p.name === "mysql_quick_query");
      const qqOut = await quickQuery!.handler(
        { sql: "SELECT * FROM `t` WHERE password='Secret99' `" },
        createMockRequestContext(),
      );
      expect(qqOut).not.toContain("Secret99");
      expect(qqOut.split("**Arguments**: ")[1]).not.toMatch(/`[^`]*`[^`]*`/);
    });

    it("D-L2/D-L3: normalizes string ssl='true' in ConnectionPool and sanitizes processlist/locks SQL", async () => {
      const pool = new ConnectionPool({
        host: "localhost",
        port: 3306,
        user: "u",
        password: "p",
        database: "db",
        ssl: "true",
      });
      expect(pool).toBeDefined();
      const internalOpts = (
        pool as unknown as { buildMysqlPoolOptions: () => { ssl?: unknown } }
      ).buildMysqlPoolOptions();
      expect(internalOpts.ssl).toEqual({});

      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery
        .mockResolvedValueOnce({
          rows: [{ Id: 1, Info: "CREATE USER 'u'@'%' IDENTIFIED BY 'Secret12'\x1b[31m" }],
        })
        .mockResolvedValueOnce({
          rows: [{ waiting_query: "SET PASSWORD = 'Secret34'\x07", blocking_query: "SELECT 1" }],
        })
        .mockResolvedValueOnce({ rows: [] });

      const procRes = createProcesslistResource(adapter as unknown as MySQLAdapter);
      const procs = (await procRes.handler("mysql://processlist", createMockRequestContext())) as {
        processes: Array<{ Info: string }>;
      };
      expect(procs.processes[0]?.Info).toBe("CREATE USER 'u'@'%' IDENTIFIED BY '[REDACTED]'");

      const locksRes = createLocksResource(adapter as unknown as MySQLAdapter);
      const locks = (await locksRes.handler("mysql://locks", createMockRequestContext())) as {
        lockWaits: Array<{ waiting_query: string }>;
      };
      expect(locks.lockWaits[0]?.waiting_query).toBe("SET PASSWORD=[REDACTED]");
    });
  });
});
