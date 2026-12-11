import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ServerResponse } from "node:http";
import type { AuthenticatedContext } from "../auth/middleware.js";
import { checkToolScope, isPublicPath } from "../transports/http/server/utils.js";
import { runWithAuthContext, getAuthContext } from "../auth/auth-context.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { BackupManager } from "../audit/backup-manager/index.js";
import type { SnapshotQueryAdapter } from "../audit/backup-manager/index.js";
import {
  stripLeadingSqlComments,
  validateSqlSafety,
} from "../adapters/database-adapter/validation.js";
import { validateWhereClause } from "../utils/validators.js";
import { isReadOnlyMysqlStatement } from "../codemode/readonly-context.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { ExecuteCodeSchema } from "../adapters/mysql/tools/codemode/index.js";
import { createVectorSearchTool } from "../adapters/mysql/tools/vector/search.js";
import { createEventCreateTool } from "../adapters/mysql/tools/events/manage.js";
import { createSecurityAuditTool } from "../adapters/mysql/tools/security/audit.js";
import { createAuditRestoreBackupTool } from "../adapters/mysql/tools/admin/audit-backup.js";
import { escapePromLabel } from "../observability/metrics/prometheus.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { createCreateViewTool } from "../adapters/mysql/tools/schema/views.js";
import { transformAutoReturn } from "../codemode/auto-return.js";
import {
  createJsRegexTracker,
  isBlockEndAtTracker,
  trackJsPlainSlice,
} from "../codemode/js-regex-tracker.js";
import { CodeModeSecurityManager } from "../codemode/security.js";
import { createVectorGetTool } from "../adapters/mysql/tools/vector/storage.js";
import { getServerVersion } from "../adapters/mysql/tools/vector/helpers.js";
import { JsonKeysSchema } from "../adapters/mysql/schemas/json/extract.js";
import { createCorrelationTool } from "../adapters/mysql/tools/stats/comparative/correlation.js";
import {
  createMockMySQLAdapter,
  createMockRequestContext,
  createMockQueryResult,
} from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";

function createMockServerResponse(): {
  res: ServerResponse;
  writeHead: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
} {
  const writeHead = vi.fn();
  const end = vi.fn();
  const res = {
    writeHead,
    end,
    setHeader: vi.fn(),
  } as unknown as ServerResponse;
  return { res, writeHead, end };
}

describe("Audit Remediation Regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("C1-C4: Scope, Batch Dispatch, Auth Context & Fail-Closed Defaults", () => {
    it("C1: enforces scopes on every item of JSON-RPC 2.0 batch arrays and rejects malformed batches", () => {
      const readAuth: AuthenticatedContext = {
        authenticated: true,
        scopes: ["read"],
        claims: { sub: "reader-1" },
      };

      const { res: resForbidden, writeHead: headForbidden } = createMockServerResponse();
      const allowed = checkToolScope(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mysql_read_query" } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "mysql_drop_table" } },
        ],
        readAuth,
        resForbidden,
      );
      expect(allowed).toBe(false);
      expect(headForbidden).toHaveBeenCalledWith(403, expect.any(Object));

      const { res: resEmpty, writeHead: headEmpty } = createMockServerResponse();
      expect(checkToolScope([], readAuth, resEmpty)).toBe(false);
      expect(headEmpty).toHaveBeenCalledWith(400, expect.any(Object));
    });

    it("C2: isolates live auth claims inside runWithAuthContext", () => {
      expect(getAuthContext()).toBeUndefined();
      const ctx: AuthenticatedContext = {
        authenticated: true,
        scopes: ["write"],
        claims: { sub: "alice" },
      };
      const seen = runWithAuthContext(ctx, () => getAuthContext());
      expect(seen?.claims?.sub).toBe("alice");
      expect(getAuthContext()).toBeUndefined();
    });

    it("C3: fails closed to admin for unknown tools and enforces admin on shell dump/export", () => {
      expect(getRequiredScope("never_registered_tool")).toBe("admin");
      expect(getRequiredScope("mysqlsh_dump_instance")).toBe("admin");
      expect(getRequiredScope("mysqlsh_dump_schemas")).toBe("admin");
      expect(getRequiredScope("mysqlsh_dump_tables")).toBe("admin");
      expect(getRequiredScope("mysqlsh_export_table")).toBe("admin");
    });

    it("C4: enforces db:{name} and table:{db}:{table} resource scopes", () => {
      const scopedAuth: AuthenticatedContext = {
        authenticated: true,
        scopes: ["read", "db:public_db"],
        claims: { sub: "scoped-user" },
      };
      const { res: r1, writeHead: w1 } = createMockServerResponse();
      const blockedDb = checkToolScope(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "mysql_read_query", arguments: { schema: "secret_db" } },
        },
        scopedAuth,
        r1,
      );
      expect(blockedDb).toBe(false);
      expect(w1).toHaveBeenCalledWith(403, expect.any(Object));

      const tableAuth: AuthenticatedContext = {
        authenticated: true,
        scopes: ["read", "table:public_db:users"],
        claims: { sub: "table-user" },
      };
      const { res: r2, writeHead: w2 } = createMockServerResponse();
      const blockedTable = checkToolScope(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "mysql_read_query",
            arguments: { query: "SELECT * FROM public_db.orders" },
          },
        },
        tableAuth,
        r2,
        "public_db",
      );
      expect(blockedTable).toBe(false);
      expect(w2).toHaveBeenCalledWith(403, expect.any(Object));
    });
  });

  describe("C5-C7: Single-Pass SQL Lexer, BackupManager Gate & WHERE Validation", () => {
    it("C5: prevents executable comment desync and unspaced -- comment tricks", () => {
      const stripped = stripLeadingSqlComments("/*outer*/ /*!50000 DROP TABLE users */");
      expect(stripped).toContain("DROP TABLE users");

      expect(() => validateSqlSafety("/*outer*/ /*!50000 DROP TABLE users */", true)).toThrow();
      expect(() => validateSqlSafety("/*!50000 /*inner*/ DROP TABLE users */", true)).toThrow();
      expect(() => validateSqlSafety("--no_space\nSELECT 1", true)).toThrow();
      expect(() => validateSqlSafety("SELECT '--not_a_comment' FROM t", true)).not.toThrow();
    });

    it("C6: rejects unsafe table/schema identifiers before executing snapshot SQL", async () => {
      const mgr = new BackupManager(
        {
          enabled: true,
          includeData: false,
          maxAgeDays: 30,
          maxCount: 100,
          maxDataSizeBytes: 1024 * 1024,
        },
        "/tmp/audit.jsonl",
      );
      const executeQuery = vi.fn().mockResolvedValue({ rows: [] });
      const rawQuery = vi.fn().mockResolvedValue({ rows: [] });
      const adapter: SnapshotQueryAdapter = { executeQuery, rawQuery };

      const snap = await mgr.createSnapshot(
        "mysql_drop_table",
        { table: "bad; DROP TABLE x", database: "testdb" },
        "req-1",
        adapter,
      );
      expect(snap).toBeUndefined();
      expect(executeQuery).not.toHaveBeenCalled();
      expect(rawQuery).not.toHaveBeenCalled();
    });

    it("C7: blocks stacked semicolons, subqueries, and tautologies in WHERE clauses", () => {
      expect(() => validateWhereClause("1=1 OR (SELECT 1)")).toThrow();
      expect(() => validateWhereClause("id = 1; DROP TABLE users")).toThrow();
      expect(() => validateWhereClause("status = 'active' AND id > 10")).not.toThrow();
    });
  });

  describe("H1-H8: Code Mode Readonly Lexer & Sandbox Hardening", () => {
    it("H1-H2: allows ProxySQL (SELECT ...) & CHECK TABLE while blocking FOR UPDATE & quote-desync", () => {
      expect(isReadOnlyMysqlStatement("(SELECT * FROM mysql.user)")).toBe(true);
      expect(isReadOnlyMysqlStatement("CHECK TABLE users")).toBe(true);
      expect(isReadOnlyMysqlStatement("SELECT * FROM users FOR UPDATE")).toBe(false);
      expect(isReadOnlyMysqlStatement("SELECT '/*' FROM t; DELETE FROM t")).toBe(false);
    });

    it("H5-H8: enforces clamped timeout, strict mode, atob/btoa, and bounded/redacted console logs", async () => {
      expect(ExecuteCodeSchema.safeParse({ code: "return 1", timeout: 0 }).success).toBe(false);
      expect(ExecuteCodeSchema.safeParse({ code: "return 1", timeout: 999999 }).success).toBe(false);
      expect(ExecuteCodeSchema.safeParse({ code: "return 1", timeout: 5000 }).success).toBe(true);

      const sandbox = CodeModeSandbox.create({ memoryLimitMb: 64, timeoutMs: 2000 });
      try {
        const strictRes = await sandbox.execute("undeclaredVar = 42; return 1;", {});
        expect(strictRes.success).toBe(false);

        const b64Res = await sandbox.execute(
          'const enc = btoa("Hello!"); const dec = atob(enc); return { enc, dec };',
          {},
        );
        expect(b64Res.success).toBe(true);
        expect(b64Res.result).toEqual({ enc: "SGVsbG8h", dec: "Hello!" });

        const invalidAtob = await sandbox.execute('return atob("a");', {});
        expect(invalidAtob.success).toBe(false);

        const secretRes = await sandbox.execute(
          'console.log("Authorization: Bearer super_secret_token_999"); return true;',
          {},
        );
        expect(secretRes.success).toBe(true);
        expect(secretRes.logs.join("\n")).not.toContain("super_secret_token_999");
      } finally {
        sandbox.dispose();
      }
    });
  });

  describe("H19-H23, M6, M8, M10: Tool SQLi, Filters, Paths, Prometheus & Transactional Restore", () => {
    it("H19: rejects unsafe vector search filter expressions before querying", async () => {
      const adapter = createMockMySQLAdapter();
      const tool = createVectorSearchTool(adapter as unknown as MySQLAdapter);
      const res = (await tool.handler(
        {
          table: "t1",
          column: "v1",
          queryVector: [1, 2],
          filter: "1=1; DROP TABLE t1",
        },
        createMockRequestContext(),
      )) as { success: boolean; category?: string };
      expect(res.success).toBe(false);
      expect(res.category).toBe("validation");
      expect(adapter.executeReadQuery).not.toHaveBeenCalled();
    });

    it("H21: doubles backslashes before quotes in mysql_event_create COMMENT literals", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.executeQuery.mockResolvedValue(createMockQueryResult([]));
      const tool = createEventCreateTool(adapter as unknown as MySQLAdapter);
      const res = (await tool.handler(
        {
          name: "ev_escape_test",
          schedule: "EVERY 1 HOUR",
          body: "DO SET @x = 1",
          comment: "test\\'breakout",
        },
        createMockRequestContext(),
      )) as { success: boolean };
      expect(res.success).toBe(true);
      const sql = adapter.executeQuery.mock.calls[0]?.[0] as string;
      expect(sql).toContain("COMMENT 'test\\\\''breakout'");
    });

    it("H23d: requires at least one filter on mysql_security_audit", async () => {
      const adapter = createMockMySQLAdapter();
      const tool = createSecurityAuditTool(adapter as unknown as MySQLAdapter);
      const res = (await tool.handler({}, createMockRequestContext())) as {
        success: boolean;
        error?: string;
      };
      expect(res.success).toBe(false);
      expect(res.error).toContain("At least one filter");
    });

    it("M8: checks public path boundaries cleanly", () => {
      expect(isPublicPath("/metrics-admin", ["/metrics/*"])).toBe(false);
      expect(isPublicPath("/metrics", ["/metrics"])).toBe(true);
      expect(isPublicPath("/metrics/extra", ["/metrics*"])).toBe(false);
      expect(isPublicPath("/api/auth/login", ["/api/auth/*"])).toBe(true);
    });

    it("M6: escapes Prometheus label backslashes, quotes, and newlines", () => {
      expect(escapePromLabel('line1\nline2"quoted\\slash')).toBe(
        'line1\\nline2\\"quoted\\\\slash',
      );
    });

    it("M10: splits transactional backup restore statements without breaking on quoted semicolons", async () => {
      const mockConn = { query: vi.fn() };
      const getSnapshot = vi.fn().mockResolvedValue({
        ddl: "CREATE TABLE t (note VARCHAR(50) DEFAULT 'a;b');\nINSERT INTO t VALUES ('c;d');",
        metadata: { target: "t" },
      });
      const adapter = {
        getBackupManager: vi.fn().mockReturnValue({ getSnapshot }),
        beginTransaction: vi.fn().mockResolvedValue("tx-99"),
        getTransactionConnection: vi.fn().mockReturnValue(mockConn),
        executeOnConnection: vi.fn().mockResolvedValue({ rows: [], rowsAffected: 0 }),
        commitTransaction: vi.fn().mockResolvedValue(undefined),
        rollbackTransaction: vi.fn().mockResolvedValue(undefined),
      } as unknown as MySQLAdapter & {
        executeOnConnection: ReturnType<typeof vi.fn>;
        commitTransaction: ReturnType<typeof vi.fn>;
      };
      const tool = createAuditRestoreBackupTool(adapter);
      const res = (await tool.handler(
        { filename: "snap.sql", includeData: false },
        createMockRequestContext(),
      )) as { success: boolean };
      expect(res.success).toBe(true);
      expect(adapter.executeOnConnection).toHaveBeenCalledTimes(2);
      expect(adapter.executeOnConnection).toHaveBeenNthCalledWith(
        1,
        mockConn,
        "CREATE TABLE t (note VARCHAR(50) DEFAULT 'a;b')",
      );
      expect(adapter.executeOnConnection).toHaveBeenNthCalledWith(
        2,
        mockConn,
        "INSERT INTO t VALUES ('c;d')",
      );
      expect(adapter.commitTransaction).toHaveBeenCalledWith("tx-99");
    });

    it("Pass4 A1-A3: extracts STRAIGHT_JOIN, LOAD DATA INTO TABLE, and CHECKSUM TABLE targets", () => {
      const straightJoin = extractSqlTargets(
        "SELECT * FROM a.t1 STRAIGHT_JOIN b.t2 ON a.t1.id = b.t2.id",
      );
      expect(straightJoin.targets).toEqual([
        { database: "a", table: "t1" },
        { database: "b", table: "t2" },
      ]);

      const loadData = extractSqlTargets(
        "LOAD DATA INFILE '/tmp/f.csv' INTO TABLE db2.secret FIELDS TERMINATED BY ','",
      );
      expect(loadData.targets).toEqual([{ database: "db2", table: "secret" }]);

      const checksum = extractSqlTargets("CHECKSUM TABLE db1.audit_tbl");
      expect(checksum.targets).toEqual([
        { database: "db1", table: "audit_tbl" },
      ]);
    });

    it("Pass4 B1: blocks unsafe DDL/multi-statement view definition via validateSqlSafety", async () => {
      const adapter = createMockMySQLAdapter();
      const tool = createCreateViewTool(adapter as unknown as MySQLAdapter);
      const res = await tool.handler(
        { name: "bad_view", definition: "SELECT 1; DROP TABLE users" },
        createMockRequestContext(),
      );
      expect(res).toMatchObject({ success: false });
      expect(adapter.executeQuery).not.toHaveBeenCalled();
    });

    it("Pass4 C2-C3: splits do...while before (expr), recognizes catch blocks, and allows \\uXXXX inside strings", () => {
      const tracker = createJsRegexTracker();
      const catchStmt = "try {} catch (e) {}";
      trackJsPlainSlice(tracker, catchStmt, 0, catchStmt.length);
      expect(isBlockEndAtTracker(tracker)).toBe(true);
      const transformed = transformAutoReturn("do { x++; } while (x < 3)\n(1 + 2)");
      expect(transformed).toContain("\nreturn (1 + 2)");

      const sec = new CodeModeSecurityManager();
      expect(sec.validateCode('const s = "\\u0041"; s').valid).toBe(true);
      expect(sec.validateCode("const \\u0061 = 1;").valid).toBe(false);
    });

    it("Pass4 D1: routes vector_get and getServerVersion fallback through executeReadQuery", async () => {
      const adapter = createMockMySQLAdapter();
      adapter.getHealth.mockResolvedValue({
        connected: true,
        version: "0.0.0",
        latencyMs: 1,
        poolStats: { active: 0, idle: 1, waiting: 0, totalQueries: 0 },
      });
      adapter.describeTable.mockResolvedValue({
        name: "vecs",
        type: "table",
        columns: [
          { name: "id", type: "int", nullable: false, primaryKey: true, defaultValue: null, autoIncrement: false },
          { name: "emb", type: "vector(3)", nullable: false, primaryKey: false, defaultValue: null, autoIncrement: false },
        ],
      });
      adapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([{ version: "9.1.0" }]))
        .mockResolvedValueOnce(
          createMockQueryResult([{ id: 1, vector_str: "[1,2,3]" }]),
        );

      const tool = createVectorGetTool(adapter as unknown as MySQLAdapter);
      const res = await tool.handler(
        { table: "vecs", column: "emb", id: 1 },
        createMockRequestContext(),
      );
      expect(res).toMatchObject({ success: true });
      expect(adapter.rawQuery).not.toHaveBeenCalled();
      expect(adapter.executeQuery).not.toHaveBeenCalled();

      const versionInfo = await getServerVersion(adapter as unknown as MySQLAdapter);
      expect(versionInfo.major).toBe(0);
    });

    it("Pass4 D4 & D7: rejects malicious JsonKeys key alias and parses stringified correlation numbers", async () => {
      expect(() =>
        JsonKeysSchema.parse({
          table: "docs",
          column: "data",
          key: "$.a'; DROP TABLE x;--",
        }),
      ).toThrow();

      const adapter = createMockMySQLAdapter();
      adapter.executeReadQuery
        .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
        .mockResolvedValueOnce(
          createMockQueryResult([
            { COLUMN_NAME: "x", DATA_TYPE: "double" },
            { COLUMN_NAME: "y", DATA_TYPE: "double" },
          ]),
        )
        .mockResolvedValueOnce(
          createMockQueryResult([
            {
              correlation: "0.9125",
              sample_size: "12",
              mean_x: "5.5",
              std_x: "1.2",
              mean_y: "10.0",
              std_y: "2.4",
            },
          ]),
        );

      const tool = createCorrelationTool(adapter as unknown as MySQLAdapter);
      const res = await tool.handler(
        { table: "metrics", column1: "x", column2: "y" },
        createMockRequestContext(),
      );
      expect(res).toMatchObject({
        success: true,
        data: {
          correlation: 0.9125,
          sampleSize: 12,
          column1Stats: { mean: 5.5, stddev: 1.2 },
          column2Stats: { mean: 10.0, stddev: 2.4 },
        },
      });
    });

    it("returns default suggestion for handler-level ZodError and ValidationError", async () => {
      const { z } = await import("zod");
      const { formatHandlerErrorResponse } = await import(
        "../adapters/mysql/tools/core/error-helpers.js"
      );
      const parsed = z.object({ id: z.number() }).safeParse({ id: "bad" });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        const res = formatHandlerErrorResponse(parsed.error);
        expect(res).toMatchObject({
          success: false,
          code: "VALIDATION_ERROR",
          recoverable: false,
          suggestion:
            "Check parameter names, types, and required fields against the tool schema.",
        });
      }
      const valErr = new Error("Bad field");
      valErr.name = "ValidationError";
      const valRes = formatHandlerErrorResponse(valErr);
      expect(valRes).toMatchObject({
        success: false,
        code: "VALIDATION_ERROR",
        recoverable: false,
        suggestion:
          "Check parameter names, types, and required fields against the tool schema.",
      });
    });
  });
});
