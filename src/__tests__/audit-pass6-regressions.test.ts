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
import { JsonExtractSchema } from "../adapters/mysql/schemas/json/extract.js";
import { RegexpMatchSchema } from "../adapters/mysql/schemas/text/basic.js";
import { FulltextSearchSchema } from "../adapters/mysql/schemas/text/fulltext.js";
import { StatsRowNumberSchema } from "../adapters/mysql/tools/stats/window/schemas.js";
import { DescriptiveStatsSchema } from "../adapters/mysql/tools/stats/descriptive/schemas.js";
import { SchemaSnapshotSchema } from "../adapters/mysql/schemas/introspection/analysis.js";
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
});
