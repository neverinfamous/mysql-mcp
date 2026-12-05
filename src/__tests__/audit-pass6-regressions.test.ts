import { describe, it, expect, vi } from "vitest";
import ivm from "isolated-vm";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { CreateTableSchema } from "../adapters/mysql/schemas/core/tables.js";
import { createCreateTableTool } from "../adapters/mysql/tools/core/tables.js";
import { validateAstOrError } from "../codemode/ast-validator.js";
import { CodeModeSandbox } from "../codemode/sandbox.js";
import { executeMysqlIsolate } from "../codemode/sandbox-ivm.js";
import { JsonRemoveOutputSchema } from "../adapters/mysql/schemas/json/output.js";
import { ModifyDocSchema } from "../adapters/mysql/schemas/docstore.js";
import { createTimeSeriesToolStats } from "../adapters/mysql/tools/stats/descriptive/time-series.js";
import { createStatsHypothesisTool } from "../adapters/mysql/tools/stats/hypothesis.js";
import { VectorSearchSchema } from "../adapters/mysql/schemas/vector.js";
import { ContainsSchema, DistanceSchema } from "../adapters/mysql/schemas/spatial/queries.js";
import { JsonExtractSchema, JsonGetSchema, JsonKeysSchema } from "../adapters/mysql/schemas/json/extract.js";
import { JsonArrayAppendSchema } from "../adapters/mysql/schemas/json/modify-array.js";
import { AuditSearchSchema, ServerConfigSchema } from "../adapters/mysql/schemas/admin/audit.js";
import { hasValidWgs84WktCoords } from "../adapters/mysql/schemas/spatial/setup.js";
import { RoleListSchema } from "../adapters/mysql/tools/roles/list.js";
import { createQueryRewriteTool } from "../adapters/mysql/tools/performance/optimization.js";
import { getSnapshotInDir } from "../audit/backup-manager/snapshot-store.js";
import { registerObservabilityResource } from "../server/mcp-server/system-resources.js";
import { runWithAuthContext } from "../auth/auth-context.js";
import { ProtocolError, McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { RegexpMatchSchema } from "../adapters/mysql/schemas/text/basic.js";
import { FulltextSearchSchema } from "../adapters/mysql/schemas/text/fulltext.js";
import { StatsRowNumberSchema } from "../adapters/mysql/tools/stats/window/schemas.js";
import { DescriptiveStatsSchema } from "../adapters/mysql/tools/stats/descriptive/schemas.js";
import { SchemaSnapshotSchema } from "../adapters/mysql/schemas/introspection/analysis.js";
import { getTransactionTools } from "../adapters/mysql/tools/transactions.js";
import { PointSchema, PolygonSchema } from "../adapters/mysql/schemas/spatial/operations-geom.js";
import { GeoJSONSchema } from "../adapters/mysql/schemas/spatial/operations-transform.js";
import { parseMySQLConnectionString } from "../server/mcp-server/config.js";
import { createMockMySQLAdapter, createMockRequestContext } from "./mocks/index.js";

describe("Pass 6 audit regression guards", () => {
  describe("Subsystem A: Global/privileged SQL scope targets & adapter connect coalescing", () => {
    it("marks global/admin statements as hasDynamicOrGlobal while keeping FLUSH TABLES table-scoped", () => {
      const globalStatements = [
        "FLUSH PRIVILEGES",
        "FLUSH TABLES WITH READ LOCK",
        "RESTART",
        "SET PASSWORD FOR 'u'@'localhost' = 'secret'",
        "CREATE RESOURCE GROUP rg TYPE = USER",
        "START REPLICA",
      ];
      for (const sql of globalStatements) {
        const res = extractSqlTargets(sql);
        expect(res.hasDynamicOrGlobal).toBe(true);
      }

      const tableScoped = extractSqlTargets("FLUSH TABLES orders, items");
      expect(tableScoped.hasDynamicOrGlobal).toBe(false);
      expect(tableScoped.targets).toEqual([
        { table: "orders" },
        { table: "items" },
      ]);
    });

    it("coalesces concurrent connect() and ensureConnection() calls to one ConnectionPool initialization", async () => {
      const adapter = new MySQLAdapter();
      let releaseInit!: () => void;
      const initGate = new Promise<void>((resolve) => {
        releaseInit = resolve;
      });
      const initSpy = vi
        .spyOn(ConnectionPool.prototype, "initialize")
        .mockImplementation(async () => {
          await initGate;
        });

      try {
        const cfg = {
          type: "mysql" as const,
          host: "db.internal",
          port: 3306,
          username: "root",
          password: "pw",
          database: "appdb",
        };
        const p1 = adapter.connect(cfg);
        const p2 = adapter.connect(cfg);
        const p3 = adapter.ensureConnection();

        await Promise.resolve();
        releaseInit();
        await Promise.all([p1, p2, p3]);

        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(adapter.isConnected()).toBe(true);
      } finally {
        initSpy.mockRestore();
      }
    });
  });

  describe("Subsystem B: Column type validation and scalar default quoting", () => {
    it("rejects SQL injection fragments inside column types and object defaults", () => {
      const badType = CreateTableSchema.safeParse({
        name: "users",
        columns: [{ name: "id", type: "INT(11; DROP TABLE x)", primaryKey: true }],
      });
      expect(badType.success).toBe(false);

      const badDefault = CreateTableSchema.safeParse({
        name: "users",
        columns: [
          { name: "id", type: "INT", primaryKey: true, default: { nested: 1 } },
        ],
      });
      expect(badDefault.success).toBe(false);
    });

    it("quotes non-allowlisted default functions like SLEEP(5) while allowing CURRENT_TIMESTAMP(3)", async () => {
      const executedSql: string[] = [];
      const mockAdapter = createMockMySQLAdapter();
      mockAdapter.executeQuery.mockImplementation(async (sql: string) => {
        executedSql.push(sql);
        return { rows: [], rowsAffected: 0, executionTimeMs: 1 };
      });
      const tool = createCreateTableTool(mockAdapter);
      const ctx = createMockRequestContext();

      const res = await tool.handler(
        {
          name: "events",
          columns: [
            { name: "id", type: "INT", primaryKey: true, autoIncrement: true },
            { name: "note", type: "VARCHAR(64)", default: "SLEEP(5)" },
            {
              name: "created_at",
              type: "TIMESTAMP(3)",
              default: "CURRENT_TIMESTAMP(3)",
            },
          ],
        },
        ctx,
      );

      expect(res).toMatchObject({ success: true });
      const sql = executedSql[0] ?? "";
      expect(sql).toContain("DEFAULT 'SLEEP(5)'");
      expect(sql).toContain("DEFAULT CURRENT_TIMESTAMP(3)");
    });
  });

  describe("Subsystem C: AST computed-property tracking and isolate hardening", () => {
    it("blocks computed bracket access resolved through mutable bindings and template literals", () => {
      const letRes = validateAstOrError('let k = "constructor"; [].filter[k];');
      expect(letRes).not.toBeNull();
      expect(letRes?.success).toBe(false);

      const tmplRes = validateAstOrError('[].filter[`${"con"}${"structor"}`];');
      expect(tmplRes).not.toBeNull();
      expect(tmplRes?.success).toBe(false);
    });

    it("keeps sandbox helpers non-writable, freezes mysql surface, and omits global inside isolate", async () => {
      const sandbox = CodeModeSandbox.create({ timeoutMs: 3000, memoryLimitMb: 32 });
      const astGlobalErr = sandbox.execute("return typeof global;", {});
      await expect(astGlobalErr).resolves.toMatchObject({
        success: false,
        code: "VALIDATION_ERROR",
      });

      const writeHelperRes = await sandbox.execute(
        '__safe_stringify = "tampered"; return 1;',
        { core: { ping: async () => "ok" } },
      );
      expect(writeHelperRes.success).toBe(false);

      const freezeRes = await executeMysqlIsolate(
        ivm,
        'return { hasGlobal: typeof global !== "undefined", mysqlFrozen: Object.isFrozen(mysql) };',
        { core: { ping: async () => "ok" } },
        3000,
        32,
      );
      expect(freezeRes.success).toBe(true);
      expect(freezeRes.result).toEqual({
        hasGlobal: false,
        mysqlFrozen: true,
      });
    });
  });

  describe("Subsystem D: Output schemas, docstore, stats NULL/IS NOT NULL, and strict unknown-key rejection", () => {
    it("retains changed and suggestion on JsonRemoveOutputSchema and rejects undefined values in ModifyDocSchema", () => {
      const out = JsonRemoveOutputSchema.parse({
        success: true,
        data: { rowsAffected: 1, changed: true, suggestion: "Path removed" },
      });
      expect(out.data?.changed).toBe(true);
      expect(out.data?.suggestion).toBe("Path removed");

      const badDoc = ModifyDocSchema.safeParse({
        collection: "items",
        filter: "_id = '1'",
        set: { title: undefined },
      });
      expect(badDoc.success).toBe(false);
    });

    it("appends IS NOT NULL on timeColumn in stats_time_series and handles null n safely in stats_hypothesis", async () => {
      const queries: string[] = [];
      const mockAdapter = createMockMySQLAdapter();
      mockAdapter.executeReadQuery.mockImplementation(async (sql: string) => {
        queries.push(sql);
        if (sql.includes("information_schema.COLUMNS")) {
          return {
            rows: [
              { COLUMN_NAME: "amount", DATA_TYPE: "decimal" },
              { COLUMN_NAME: "created_at", DATA_TYPE: "datetime" },
            ],
            executionTimeMs: 1,
          };
        }
        return { rows: [{ n: null, mean: null, stddev: null }], executionTimeMs: 1 };
      });
      const ctx = createMockRequestContext();

      const tsTool = createTimeSeriesToolStats(mockAdapter);
      await tsTool.handler(
        { table: "orders", valueColumn: "amount", timeColumn: "created_at" },
        ctx,
      );
      expect(queries.some((q) => q.includes("`created_at` IS NOT NULL"))).toBe(true);

      const hypTool = createStatsHypothesisTool(mockAdapter);
      const hypRes = await hypTool.handler(
        { table: "orders", column: "amount", hypothesizedMean: 10 },
        ctx,
      );
      expect(hypRes).toMatchObject({
        success: false,
        code: "VALIDATION_ERROR",
      });
    });

    it("rejects unknown extra keys on strict Subsystem D input schemas while allowing aliases", () => {
      const strictChecks = [
        VectorSearchSchema.safeParse({
          tableName: "docs",
          vector: [0.1, 0.2],
          unexpectedKey: true,
        }),
        ContainsSchema.safeParse({
          table: "places",
          column: "geom",
          polygon: "POLYGON((0 0, 1 0, 1 1, 0 1, 0 0))",
          unexpectedKey: true,
        }),
        DistanceSchema.safeParse({
          table: "places",
          column: "geom",
          point: { longitude: 0, latitude: 0 },
          unexpectedKey: true,
        }),
        JsonExtractSchema.safeParse({
          table: "docs",
          column: "payload",
          path: "$.name",
          unexpectedKey: true,
        }),
        RegexpMatchSchema.safeParse({
          table: "logs",
          column: "msg",
          pattern: "err",
          unexpectedKey: true,
        }),
        FulltextSearchSchema.safeParse({
          table: "articles",
          columns: ["body"],
          query: "mysql",
          unexpectedKey: true,
        }),
        StatsRowNumberSchema.safeParse({
          table: "orders",
          orderBy: "id",
          unexpectedKey: true,
        }),
        DescriptiveStatsSchema.safeParse({
          table: "orders",
          column: "total",
          unexpectedKey: true,
        }),
        SchemaSnapshotSchema.safeParse({
          schema: "appdb",
          unexpectedKey: true,
        }),
      ];

      for (const parsed of strictChecks) {
        expect(parsed.success).toBe(false);
      }

      expect(
        VectorSearchSchema.safeParse({ tableName: "docs", vector: [0.1, 0.2] }).success,
      ).toBe(true);
      expect(
        JsonExtractSchema.safeParse({
          tableName: "docs",
          col: "payload",
          json_path: "name",
        }).success,
      ).toBe(true);
      expect(
        StatsRowNumberSchema.safeParse({ tableName: "orders", order_by: "id" }).success,
      ).toBe(true);
    });
  });

  describe("Pass 7 audit regression guards", () => {
    it("accepts scalar keys alias on single-path JSON schemas while rejecting unknown keys", () => {
      expect(
        JsonKeysSchema.safeParse({ table: "docs", column: "data", keys: "user.profile" }).success,
      ).toBe(true);
      expect(
        JsonGetSchema.safeParse({ table: "docs", column: "data", keys: "user.profile", where: "id = 1" }).success,
      ).toBe(true);
      expect(
        JsonArrayAppendSchema.safeParse({
          table: "docs",
          column: "data",
          keys: "tags",
          value: "x",
          where: "id = 1",
        }).success,
      ).toBe(true);
      expect(
        JsonKeysSchema.safeParse({ table: "docs", column: "data", keys: "a", extraField: 1 }).success,
      ).toBe(false);
    });

    it("enforces strictness and bounds on QueryRewrite, AuditSearch, and DistanceSchema", async () => {
      const mockAdapter = createMockMySQLAdapter();
      const rewriteTool = createQueryRewriteTool(mockAdapter);
      const ctx = createMockRequestContext();

      const extraRes = await rewriteTool.handler(
        { query: "SELECT 1", unknownFlag: true },
        ctx,
      );
      expect(extraRes).toMatchObject({ success: false });

      const oversizedQueryRes = await rewriteTool.handler(
        { query: "a".repeat(100_001) },
        ctx,
      );
      expect(oversizedQueryRes).toMatchObject({ success: false });

      expect(
        AuditSearchSchema.safeParse({ search: "x".repeat(1025) }).success,
      ).toBe(false);
      expect(
        DistanceSchema.safeParse({
          table: 123,
          point: { longitude: 0, latitude: 0 },
        }).success,
      ).toBe(false);
    });

    it("rejects path traversal in getSnapshotInDir and insufficient auth scope on mysql://metrics", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "snap-pass7-"));
      try {
        expect(await getSnapshotInDir(tempDir, "../evil.snapshot.json.gz")).toBeNull();
        expect(await getSnapshotInDir(tempDir, "..\\evil.snapshot.json.gz")).toBeNull();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }

      const sdkServer = new SdkMcpServer({ name: "test", version: "1.0.0" });
      const regSpy = vi.spyOn(sdkServer, "registerResource");
      registerObservabilityResource(sdkServer);
      const registeredHandler = regSpy.mock.calls[0]?.[3];
      expect(typeof registeredHandler).toBe("function");

      if (typeof registeredHandler === "function") {
        expect(() =>
          runWithAuthContext(
            { authenticated: true, scopes: [] },
            () => registeredHandler(new URL("mysql://metrics"), {}),
          ),
        ).toThrow(ProtocolError);

        const allowedRes = runWithAuthContext(
          { authenticated: true, scopes: ["read"] },
          () => registeredHandler(new URL("mysql://metrics"), {}),
        );
        expect(allowedRes).toMatchObject({
          contents: [expect.objectContaining({ uri: "mysql://metrics" })],
        });
      }
    });
  });

  describe("Pass 8 audit regression guards", () => {
    it("rejects unsafe SQL statements in mysql_transaction_execute before opening a transaction", async () => {
      const mockAdapter = createMockMySQLAdapter();
      const beginSpy = vi.spyOn(mockAdapter, "beginTransaction");
      const execTool = getTransactionTools(mockAdapter).find(
        (t) => t.name === "mysql_transaction_execute",
      );
      expect(execTool).toBeDefined();
      if (!execTool) return;

      const ctx = createMockRequestContext();
      const outfileRes = await execTool.handler(
        { statements: ["SELECT * FROM users INTO OUTFILE '/tmp/pwn.txt'"] },
        ctx,
      );
      expect(outfileRes).toMatchObject({
        success: false,
        code: "VALIDATION_ERROR",
      });
      expect(beginSpy).not.toHaveBeenCalled();

      const commentRes = await execTool.handler(
        { statements: [{ sql: "SELECT 1 -- ", params: [] }] },
        ctx,
      );
      expect(commentRes).toMatchObject({
        success: false,
        code: "VALIDATION_ERROR",
      });
      expect(beginSpy).not.toHaveBeenCalled();
    });

    it("rejects empty/boolean spatial coordinates and out-of-range scientific-notation WGS84 GeoJSON", () => {
      expect(PointSchema.safeParse({ coordinates: [false, true] }).success).toBe(false);
      expect(PointSchema.safeParse({ coordinates: ["", ""] }).success).toBe(false);
      expect(PointSchema.safeParse({ coordinates: [10, 20] }).success).toBe(true);

      expect(
        PolygonSchema.safeParse({
          coordinates: [
            [
              ["", "0"],
              [1, 0],
              [1, 1],
              ["", "0"],
            ],
          ],
        }).success,
      ).toBe(false);

      expect(
        GeoJSONSchema.safeParse({
          geoJson: JSON.stringify({ type: "Point", coordinates: [1e3, 10] }),
          srid: 4326,
        }).success,
      ).toBe(false);
      expect(
        GeoJSONSchema.safeParse({
          geoJson: JSON.stringify({ type: "Point", coordinates: [1.5e1, -4.5e1] }),
          srid: 4326,
        }).success,
      ).toBe(true);
    });

    it("enforces mysql: protocol and decodes database name in parseMySQLConnectionString", () => {
      expect(() =>
        parseMySQLConnectionString("http://user:pass@localhost:3306/appdb"),
      ).toThrow(/protocol/i);
      const parsed = parseMySQLConnectionString(
        "mysql://user:pass@localhost:3306/my%20app%2Fdb",
      );
      expect(parsed.database).toBe("my app/db");
    });
  });

  describe("Pass 9 Low regression guards", () => {
    it("rejects non-finite and non-numeric GeoJSON coordinates and scientific-notation out-of-range WKT", () => {
      expect(
        GeoJSONSchema.safeParse({
          geoJson: { type: "Point", coordinates: [Number.NaN, 10] },
          srid: 4326,
        }).success,
      ).toBe(false);
      expect(
        GeoJSONSchema.safeParse({
          geoJson: '{"type":"Point","coordinates":[null,10]}',
          srid: 4326,
        }).success,
      ).toBe(false);
      expect(
        GeoJSONSchema.safeParse({
          geoJson: '{"type":"Point","coordinates":["200","95"]}',
          srid: 4326,
        }).success,
      ).toBe(false);
      expect(
        hasValidWgs84WktCoords("POLYGON((0 0, 1e5 0, 1e5 10, 0 10, 0 0))"),
      ).toBe(false);
    });

    it("does not mutate caller input objects in admin audit preprocessors and omits explicit undefined keys", () => {
      const serverConfigInput: Record<string, unknown> = {
        action: "SET",
        key: "logLevel",
        val: "debug",
      };
      const serverConfigSnapshot = { ...serverConfigInput };
      const parsedConfig = ServerConfigSchema.parse(serverConfigInput);
      expect(parsedConfig).toEqual({
        action: "set",
        setting: "logLevel",
        value: "debug",
      });
      expect(serverConfigInput).toEqual(serverConfigSnapshot);

      const searchParsed = AuditSearchSchema.parse({ search: "DROP" });
      expect("action" in searchParsed).toBe(false);
    });
  });

  describe("Pass 10 Low regression guards", () => {
    it("rejects malformed/null JSON-array strings in PolygonSchema without throwing", () => {
      expect(PolygonSchema.safeParse({ coordinates: "[null]" }).success).toBe(false);
      expect(
        PolygonSchema.safeParse({
          coordinates: "[[[null, 0], [1, 0], [1, 1], [null, 0]]]",
        }).success,
      ).toBe(false);
    });

    it("strips alias keys and omits undefined pattern in RoleListSchema", () => {
      const aliased = RoleListSchema.parse({ name: "app_%" });
      expect(aliased).toEqual({ limit: 50, pattern: "app_%" });
      expect("name" in aliased).toBe(false);

      const defaulted = RoleListSchema.parse({});
      expect(defaulted).toEqual({ limit: 50 });
      expect("pattern" in defaulted).toBe(false);
    });
  });
});
