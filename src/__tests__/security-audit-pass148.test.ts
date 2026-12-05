/**
 * Security Audit Pass 148 Regression Tests
 *
 * Verifies Pass 6 fixes across Subsystems A, C, and D:
 * - A6-H1: Spatial WKT swap aliases (`columnName`, `geomColumn`, `columns`, `{ column }`, `tbl`, `table_name`)
 * - A6-H2/H3: Trigger and constraint nested-object schema key isolation + scope parity
 * - A6-L1: `CREATE OR REPLACE SPATIAL REFERENCE SYSTEM` global DDL scope check
 * - D6-H1: `USE <db>` blocked on shared pool connections (`validateSqlSafety` + `extractSqlTargets`)
 * - D6-M1: `InsightsManager` tenant partitioning for M2M `client_id` tokens with empty `sub`
 * - D6-L1/L2: Metadata sanitization in resources & blank/whitespace `authToken` rejection/trimming
 * - C6-M1/M2/M3/M4/L5: `SET PASSWORD FOR` error recovery & 2048-char scan, URL `?`/`#`/digit-prefix/nested
 *   credential redaction, quoted/custom `Authorization` & KV keys, and tool output sanitization
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { authorizeToolCallScope } from "../auth/scope-enforcement.js";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { validateSqlSafety } from "../adapters/database-adapter/validation.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { insightsManager } from "../utils/insights-manager.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../utils/sql-secret-redactor.js";
import { CreateTriggerSchema, DropTriggerSchema, ListTriggersSchema } from "../adapters/mysql/tools/schema/triggers-schemas.js";
import { createListConstraintsTool } from "../adapters/mysql/tools/schema/constraints.js";
import { createIndexesResource } from "../adapters/mysql/resources/indexes.js";
import { createSpatialResource } from "../adapters/mysql/resources/spatial.js";
import { createDocstoreResource } from "../adapters/mysql/resources/docstore.js";
import { createClusterResource } from "../adapters/mysql/resources/cluster.js";
import { createReplicationResource } from "../adapters/mysql/resources/replication.js";
import { loadEnvConfig } from "../cli/args/load-env-config.js";
import { createConfiguredHttpTransport } from "../server/mcp-server/transport-factory.js";
import { McpServer } from "../server/mcp-server/mcp-server.js";
import { HttpTransport } from "../transports/http/server/http-transport.js";
import { verifyBearerToken } from "../transports/http/security.js";
import { createSecurityEncryptionStatusTool } from "../adapters/mysql/tools/security/encryption.js";
import { createSecurityFirewallStatusTool } from "../adapters/mysql/tools/security/firewall.js";
import { createShowStatusTool } from "../adapters/mysql/tools/admin/monitoring/status.js";
import { createListTablesTool } from "../adapters/mysql/tools/core/tables.js";
import { buildTraceResponse } from "../adapters/mysql/tools/performance/optimizer-trace-helpers.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { AuthenticatedContext } from "../auth/middleware.js";

function authCtx(
  scopes: string[],
  sub = "sub-1",
  clientId?: string,
): AuthenticatedContext {
  return {
    authenticated: true,
    scopes,
    claims: {
      sub,
      ...(clientId !== undefined ? { client_id: clientId } : {}),
    },
  };
}

describe("Security Audit Pass 148 Regressions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    insightsManager.clear();
  });

  describe("Subsystem A: Spatial WKT aliases, trigger/constraint isolation, CREATE OR REPLACE SRS", () => {
    it("A6-H1: blocks WKT swap smuggling across columnName, geomColumn, columns, nested column, tbl, and table_name", () => {
      const payloads: Record<string, unknown>[] = [
        { table: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", columnName: "secret_db.users", polygon: "geom" },
        { table: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", geomColumn: "secret_db.users", polygon: "geom" },
        { table: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", columns: ["secret_db.users"], polygon: "geom" },
        { table: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", spatialColumn: { column: "secret_db.users" }, polygon: "geom" },
        { tbl: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", spatialColumn: "secret_db.users", polygon: "geom" },
        { table_name: "POLYGON((0 0, 0 10, 10 10, 10 0, 0 0))", spatialColumn: "secret_db.users", polygon: "geom" },
      ];
      for (const args of payloads) {
        const res = authorizeToolCallScope(["read", "db:allowed_db"], "mysql_spatial_contains", args, "allowed_db");
        expect(res.allowed).toBe(false);
      }

      const withinRes = authorizeToolCallScope(
        ["read", "db:allowed_db"],
        "mysql_spatial_within",
        { table_name: "POINT(0 0)", geomColumn: "secret_db.users", geometry: "geom" },
        "allowed_db",
      );
      expect(withinRes.allowed).toBe(false);
    });

    it("A6-H2: rejects cross-key nested unwrapping in trigger schemas and enforces scope on trigger bodies", () => {
      expect(() =>
        CreateTriggerSchema.parse({
          name: { body: "secret_db.t1" },
          table: "allowed_db.pub",
          timing: "AFTER",
          event: "INSERT",
          body: "SET @x = 1",
        }),
      ).toThrow();

      expect(() =>
        DropTriggerSchema.parse({
          name: { schema: "secret_db.t1" },
        }),
      ).toThrow();

      const listParsed = ListTriggersSchema.parse({
        schema: { name: "secret_db" },
        table: { schema: "secret_db.users" },
      });
      expect(listParsed.schema).toBeUndefined();
      expect(listParsed.table).toBeUndefined();

      const scopeRes = authorizeToolCallScope(
        ["write", "db:allowed_db"],
        "mysql_create_trigger",
        {
          name: "t1",
          table: "allowed_db.pub",
          timing: "AFTER",
          event: "INSERT",
          body: { body: "INSERT INTO secret_db.users (id) VALUES (1)" },
        },
        "allowed_db",
      );
      expect(scopeRes.allowed).toBe(false);
    });

    it("A6-H3: rejects cross-key nested unwrapping in mysql_list_constraints", async () => {
      const adapter = createMockMySQLAdapter();
      const tool = createListConstraintsTool(adapter as unknown as MySQLAdapter);
      const ctx = createMockRequestContext();

      const r1 = (await tool.handler(
        { table: { schema: "secret_db.users" } },
        ctx,
      )) as { success: boolean };
      expect(r1.success).toBe(false);

      await tool.handler(
        { table: "pub", schema: { name: "secret_db" } },
        ctx,
      );
      const calls = adapter.executeReadQuery.mock.calls.map((c) => c[1] as unknown[]);
      for (const params of calls) {
        expect(params).not.toContain("secret_db");
      }
    });

    it("A6-L1: requires admin scope for CREATE OR REPLACE SPATIAL REFERENCE SYSTEM", () => {
      const extracted = extractSqlTargets(
        "CREATE OR REPLACE SPATIAL REFERENCE SYSTEM 1004326 NAME 'custom' DEFINITION 'GEOGCS[]'",
      );
      expect(extracted.hasDynamicOrGlobal).toBe(true);

      const res = authorizeToolCallScope(
        ["write", "db:allowed_db"],
        "mysql_write_query",
        { query: "CREATE OR REPLACE SPATIAL REFERENCE SYSTEM 1004326 NAME 'custom' DEFINITION 'GEOGCS[]'" },
        "allowed_db",
      );
      expect(res.allowed).toBe(false);
    });
  });

  describe("Subsystem D: Pool USE prevention, M2M Insights partitioning, metadata & authToken", () => {
    it("D6-H1: blocks USE <db> in validateSqlSafety while allowing USE INDEX hints", () => {
      expect(() => validateSqlSafety("USE secret_db", false)).toThrow(/USE statements/);
      expect(() => validateSqlSafety("INSERT INTO pub VALUES (1); USE secret_db", false)).toThrow(
        /USE statements|Multiple statements separated by semicolons/,
      );
      expect(() =>
        validateSqlSafety("SELECT * FROM pub USE INDEX (idx_name)", true),
      ).not.toThrow();
      expect(extractSqlTargets("USE secret_db").hasDynamicOrGlobal).toBe(true);
    });

    it("D6-M1: isolates InsightsManager across OAuth M2M client_id tokens with empty sub", () => {
      const svcA = authCtx(["read", "write", "db:shared"], "", "svc-a");
      const svcB = authCtx(["read", "write", "db:shared"], "", "svc-b");
      const pipeA = authCtx(["read"], "a|b", "c");
      const pipeB = authCtx(["read"], "a", "b|c");

      runWithAuthContext(svcA, () => insightsManager.append("secret from svc-a"));
      const seenByB = runWithAuthContext(svcB, () => insightsManager.getAll());
      expect(seenByB).toEqual([]);

      runWithAuthContext(pipeA, () => insightsManager.append("pipe-a insight"));
      const seenByPipeB = runWithAuthContext(pipeB, () => insightsManager.getAll());
      expect(seenByPipeB).toEqual([]);
    });

    it("D6-L1: sanitizes control chars and attaches _security_advisory in remaining resources", async () => {
      const adapter = createMockMySQLAdapter();
      const ctx = createMockRequestContext();
      (adapter as unknown as { getDefaultDatabase: () => string }).getDefaultDatabase = () =>
        "app\x1b[31mdb";

      adapter.executeReadQuery.mockResolvedValue({
        rows: [
          {
            table_name: "t\x1b[31m\n1",
            index_name: "idx\r\n1",
            column_name: "col",
            non_unique: 1,
            seq_in_index: 1,
            cardinality: 10,
            index_type: "BTREE",
            schema_name: "app\n",
            data_type: "point",
            srid: 4326,
            collection_name: "coll\x1b[2J\n1",
            row_count: 1,
            size_bytes: 16,
            id: "m1",
            host: "h\n1",
            port: 3306,
            state: "ONLINE",
            role: "PRIMARY",
            version: "8.0.39",
            Variable_name: "group_replication_group_name",
            Value: "grp\x1b[31m\n1",
            File: "binlog\n.0001",
            Position: 4,
            Binlog_Do_DB: "db\r\n",
            Binlog_Ignore_DB: "",
            Host: "rep\x1b[31m",
            Port: 3306,
          },
        ],
        rowsAffected: 0,
        executionTimeMs: 1,
      });

      const idxRes = (await createIndexesResource(adapter as unknown as MySQLAdapter).handler(
        "mysql://indexes",
        ctx,
      )) as Record<string, unknown>;
      expect(idxRes["_security_advisory"]).toBeDefined();
      expect(JSON.stringify(idxRes)).not.toContain("\x1b");

      const spRes = (await createSpatialResource(adapter as unknown as MySQLAdapter).handler(
        "mysql://spatial",
        ctx,
      )) as Record<string, unknown>;
      expect(spRes["_security_advisory"]).toBeDefined();
      expect(JSON.stringify(spRes)).not.toContain("\x1b");

      const docRes = (await createDocstoreResource(adapter as unknown as MySQLAdapter).handler(
        "mysql://docstore",
        ctx,
      )) as Record<string, unknown>;
      expect(docRes["_security_advisory"]).toBeDefined();
      expect(JSON.stringify(docRes)).not.toContain("\x1b");

      const clRes = (await createClusterResource(adapter as unknown as MySQLAdapter).handler(
        "mysql://cluster",
        ctx,
      )) as Record<string, unknown>;
      expect(clRes["_security_advisory"]).toBeDefined();
      expect(JSON.stringify(clRes)).not.toContain("\x1b");

      const repRes = (await createReplicationResource(adapter as unknown as MySQLAdapter).handler(
        "mysql://replication",
        ctx,
      )) as Record<string, unknown>;
      expect(repRes["_security_advisory"]).toBeDefined();
      expect(JSON.stringify(repRes)).not.toContain("\x1b");
    });

    it("D6-L2: rejects blank/whitespace authToken across HTTP/transport/env and trims MCP_AUTH_TOKEN", async () => {
      vi.stubEnv("MCP_AUTH_TOKEN", "  my-secret-token  ");
      const envCfg = loadEnvConfig({});
      expect(envCfg.config.authToken).toBe("my-secret-token");

      expect(verifyBearerToken("Bearer    ", "   ")).toBe(false);
      expect(verifyBearerToken("Bearer    ", "valid-token")).toBe(false);

      expect(() => new McpServer({ authToken: "" })).toThrow(/blank/i);
      expect(() => new McpServer({ authToken: "   " })).toThrow(/blank/i);
      expect(() => new HttpTransport({ port: 0, authToken: "" })).toThrow(/blank/i);
      expect(() => new HttpTransport({ port: 0, authToken: "   " })).toThrow(/blank/i);

      const mockServer = {
        getConfig: () => ({ port: 3000, authToken: "   " }),
        getAdapters: () => new Map(),
        subscriptionManager: { unsubscribeSession: () => undefined },
      } as unknown as McpServer;
      await expect(createConfiguredHttpTransport(mockServer)).rejects.toThrow(/blank/i);
    });
  });

  describe("Subsystem C: SQL/URL/KV redaction & tool DB-output sanitization", () => {
    it("C6-M1: continues redacting subsequent statements after unclosed/multiline SET PASSWORD FOR and long FOR", () => {
      const afterUnclosed = redactSqlCredentials(
        "SET PASSWORD FOR 'unclosed\n; ALTER USER 'admin'@'%' IDENTIFIED BY 'SuperSecret123!';",
      );
      expect(afterUnclosed).not.toContain("SuperSecret123!");
      expect(afterUnclosed).toContain("[REDACTED]");

      const longHost = "a".repeat(600);
      const longFor = redactSqlCredentials(
        `SET PASSWORD FOR 'app'@'${longHost}' = 'Pass1!'; CREATE USER 'u'@'%' IDENTIFIED BY 'SuperSecret123!';`,
      );
      expect(longFor).not.toContain("Pass1!");
      expect(longFor).not.toContain("SuperSecret123!");
    });

    it("C6-M2: redacts URL passwords containing ?, #, digit-prefix+/, and nested URLs without false positives on query emails", () => {
      expect(redactInlineSecrets("mysql://admin:Sup3r?Secret@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:?Secret@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(redactInlineSecrets("mysql://admin:1234/s3cr3t@db.internal:3306/app")).toBe(
        "mysql://admin:[REDACTED]@db.internal:3306/app",
      );
      expect(
        redactInlineSecrets("https://proxy:8080/forward/mysql://admin:Secret123@db:3306/app"),
      ).toBe("https://proxy:8080/forward/mysql://admin:[REDACTED]@db:3306/app");

      // Preserve non-credential URLs with query emails or /@handles
      expect(
        redactInlineSecrets("https://api.example.com:8443/users?email=alice@example.com"),
      ).toBe("https://api.example.com:8443/users?email=alice@example.com");
      expect(redactInlineSecrets("https://example.com:8443/@alice")).toBe(
        "https://example.com:8443/@alice",
      );
    });

    it("C6-M3: redacts quoted/custom Authorization headers and extended KV secret key patterns", () => {
      expect(redactInlineSecrets('Authorization: "Basic YWRtaW46c2VjcmV0"')).not.toContain(
        "YWRtaW46c2VjcmV0",
      );
      expect(redactInlineSecrets("Authorization: Hmac SuperSecret123")).toBe(
        "Authorization: Hmac [REDACTED]",
      );
      expect(redactInlineSecrets('"password"="SuperSecret123"')).not.toContain("SuperSecret123");
      expect(redactInlineSecrets('{"password": \'SuperSecret123\'}')).not.toContain(
        "SuperSecret123",
      );
      expect(redactInlineSecrets('{"password": "SuperSecret123"}')).toBe(
        '{"password":"[REDACTED]"}',
      );
      const multi = redactInlineSecrets(
        "secret_key=Secret1 signing_key=Key1 master_key=Key2 ssl_key=Key3 authorization=Basic_xyz",
      );
      expect(multi).not.toContain("Secret1");
      expect(multi).not.toContain("Key1");
      expect(multi).not.toContain("Key2");
      expect(multi).not.toContain("Key3");
      expect(multi).not.toContain("Basic_xyz");
    });

    it("C6-M4/L5: sanitizes control chars & sensitive variables in encryption, firewall, status, tables, and optimizer trace", async () => {
      const adapter = createMockMySQLAdapter();
      const ctx = createMockRequestContext();

      adapter.executeReadQuery.mockResolvedValue({
        rows: [
          { Variable_name: "keyring_secret_key", Value: "top-secret-key\x1b[31m" },
          { Variable_name: "mysql_firewall_mode", Value: "PROTECTING\x1b[31m\nFAKE" },
          { PLUGIN_NAME: "MYSQL_FIREWALL", PLUGIN_STATUS: "ACTIVE" },
          { USERHOST: "u@%", MODE: "PROTECTING", RULE: "SELECT * FROM `t\x1b[31m`" },
        ],
        rowsAffected: 0,
        executionTimeMs: 1,
      });

      const enc = (await createSecurityEncryptionStatusTool(
        adapter as unknown as MySQLAdapter,
      ).handler({}, ctx)) as { success: boolean; data: { encryptionSettings: Record<string, unknown> } };
      expect(enc.success).toBe(true);
      expect(enc.data.encryptionSettings["keyring_secret_key"]).toBe("********");

      const fw = (await createSecurityFirewallStatusTool(
        adapter as unknown as MySQLAdapter,
      ).handler({}, ctx)) as Record<string, unknown>;
      expect(JSON.stringify(fw)).not.toContain("\\u001b");

      const st = (await createShowStatusTool(adapter as unknown as MySQLAdapter).handler(
        { limit: 100 },
        ctx,
      )) as Record<string, unknown>;
      expect(JSON.stringify(st)).not.toContain("\\u001b");

      adapter.listTables.mockResolvedValue([
        { name: "users", type: "BASE TABLE", comment: "ok\x1b[2J\nFAKE", rowCount: 1 },
      ]);
      const tbls = (await createListTablesTool(adapter as unknown as MySQLAdapter).handler(
        {},
        ctx,
      )) as Record<string, unknown>;
      expect(JSON.stringify(tbls)).not.toContain("\\u001b");

      const trace = buildTraceResponse(
        [{ TRACE: JSON.stringify({ steps: [{ join_optimization: "a\x1b[31m\nFAKE" }] }) }],
        "SELECT 1\x1b[31m",
        false,
      );
      expect(JSON.stringify(trace)).not.toContain("\\u001b");
    });
  });
});
