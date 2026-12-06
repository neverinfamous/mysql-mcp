import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfigFile } from "../cli/args/load-config-file.js";
import { loadEnvConfig } from "../cli/args/load-env-config.js";
import { getScopeProfile } from "../auth/scopes.js";
import { normalizeParams } from "../codemode/api/params.js";
import { sanitizeResultWithBytes } from "../codemode/sanitize.js";
import { ExecuteCodeSchemaBase } from "../adapters/mysql/tools/codemode/schemas.js";
import { JsonNormalizeSchema } from "../adapters/mysql/schemas/json/utility.js";
import { JsonArrayAppendSchema } from "../adapters/mysql/schemas/json/modify-array.js";
import { SpatialColumnSchema } from "../adapters/mysql/schemas/spatial/setup.js";
import { createLocksResource } from "../adapters/mysql/resources/locks.js";
import { cleanSysRow } from "../adapters/mysql/tools/sysschema/resources.js";
import { createReadQueryTool } from "../adapters/mysql/tools/core/query.js";
import { buildTraceResponse } from "../adapters/mysql/tools/performance/optimizer-trace-helpers.js";
import type { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import type { RequestContext } from "../types/index.js";

const ENV_KEYS = ["MCP_HOST", "HOST"] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Code Quality Audit Pass 147 Regressions", () => {
  it("M1: loadConfigFile expands database connectionString and lets sibling fields override", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mysql-mcp-p147-"));
    tempDirs.push(dir);
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        databases: [
          {
            type: "mysql",
            connectionString: "mysql://app:pw@db.example:3307/prod",
            database: "override_db",
          },
        ],
      }),
    );
    const loaded = await loadConfigFile(cfgPath);
    expect(loaded.databases?.[0]).toMatchObject({
      type: "mysql",
      host: "db.example",
      port: 3307,
      username: "app",
      password: "pw",
      database: "override_db",
    });
  });

  it("M5: normalizeParams maps multi-arg array-first calls instead of dropping 2nd positional arg", () => {
    const normalized = normalizeParams(
      "transactionExecute",
      [["SELECT 1"], "SERIALIZABLE"],
      "transactions",
    );
    expect(normalized).toEqual({
      statements: ["SELECT 1"],
      isolationLevel: "SERIALIZABLE",
    });
  });

  it("M7: sanitizeResultWithBytes caps _truncated preview to maxResultSize and keeps extra user keys on normal path", () => {
    const forged = sanitizeResultWithBytes(
      { _truncated: true, _originalSize: 1, _maxSize: 1, preview: "A".repeat(5000) },
      128,
    );
    const envVal = forged.value as { preview: string };
    expect(envVal.preview.length).toBeLessThanOrEqual(128);

    const userObj = sanitizeResultWithBytes(
      { _truncated: true, _originalSize: 10, extra: "keep-me" },
      4096,
    );
    expect(userObj.value).toEqual({
      _truncated: true,
      _originalSize: 10,
      extra: "keep-me",
    });
  });

  it("M8/M9/M10: JSON id promotion, JsonArrayAppendSchema doc/content, and SpatialColumnSchema strict type", () => {
    const norm = JsonNormalizeSchema.parse({ table: "t", column: "c", id: 42 });
    expect(norm.where).toBe("`id` = 42");

    const appended = JsonArrayAppendSchema.parse({
      table: "t",
      column: "c",
      path: "$.a",
      doc: "x",
      where: "id = 1",
    });
    expect(appended.value).toBe("x");

    expect(() =>
      SpatialColumnSchema.parse({ table: "places", column: "loc", type: 123 }),
    ).toThrow();
    expect(
      SpatialColumnSchema.parse({ table: "places", column: "loc" }).type,
    ).toBe("GEOMETRY");
  });

  it("M11: buildTraceResponse falls back cleanly when oversized trace lacks steps array", () => {
    const big = JSON.stringify(
      Object.fromEntries(
        Array.from({ length: 1500 }, (_, i) => [`key_${String(i)}`, "x".repeat(200)]),
      ),
    );
    const res = buildTraceResponse([{ TRACE: big }], "SELECT 1") as {
      success: boolean;
      data: { _truncated?: boolean; trace: { _truncated?: boolean; summary: unknown[] } };
    };
    expect(res.success).toBe(true);
    expect(res.data._truncated).toBe(true);
    expect(res.data.trace.summary).toEqual([]);
  });

  it("M12: locks resource and sys cleanSysRow redact SQL credentials in waiting_query/blocking_query", async () => {
    const mockAdapter = {
      executeReadQuery: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [
            {
              waiting_trx_id: "1",
              waiting_query: "CREATE USER 'u'@'%' IDENTIFIED BY 'Secret123!'",
              blocking_query: "SET PASSWORD FOR 'u'@'%' = 'KeySecret!'",
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [] }),
    } as unknown as MySQLAdapter;

    const lockRes = createLocksResource(mockAdapter);
    const out = (await lockRes.handler("mysql://locks", {} as RequestContext)) as {
      lockWaits: Array<{ waiting_query: string; blocking_query: string }>;
    };
    expect(out.lockWaits[0]?.waiting_query).not.toContain("Secret123!");
    expect(out.lockWaits[0]?.blocking_query).not.toContain("KeySecret!");

    const cleaned = cleanSysRow({
      waiting_query: "ALTER USER 'a'@'localhost' IDENTIFIED BY 'TopSecret!'",
      blocking_query: "SET PASSWORD = 'AnotherSecret!'",
    });
    expect(cleaned["waiting_query"]).not.toContain("TopSecret!");
    expect(cleaned["blocking_query"]).not.toContain("AnotherSecret!");
  });

  it("L2/L4/L6/L8: env host trim, timeout bounds, limit+1 lookahead, and scope array equality", async () => {
    process.env["MCP_HOST"] = "   ";
    expect(loadEnvConfig({ connectionLimit: 10 }).config.host).toBeUndefined();

    expect(() => ExecuteCodeSchemaBase.parse({ code: "1", timeout: 0 })).toThrow();

    const scopes = ["read", "db:a"];
    const p1 = getScopeProfile(scopes);
    scopes[1] = "db:b";
    const p2 = getScopeProfile(scopes);
    expect(p2).not.toBe(p1);
    expect(p2.dbScopes.has("b")).toBe(true);

    const exact50Adapter = {
      executeReadQuery: vi.fn().mockResolvedValue({
        rows: Array.from({ length: 50 }, (_, i) => ({ id: i + 1 })),
        executionTimeMs: 1,
      }),
    } as unknown as MySQLAdapter;
    const readTool = createReadQueryTool(exact50Adapter);
    const pageOut = (await readTool.handler(
      { query: "SELECT id FROM t" },
      {} as RequestContext,
    )) as { data: { rows: unknown[]; nextCursor?: string } };
    expect(pageOut.data.rows).toHaveLength(50);
    expect(pageOut.data.nextCursor).toBeUndefined();
  });
});
