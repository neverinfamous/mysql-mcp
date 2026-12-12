/**
 * mysql-mcp - Tool Filtering, Observability & Audit Performance Benchmarks
 *
 * Measures filter parsing, SystemDb initialization/pruning, AuditInterceptor + AuditLogger,
 * token estimation, schema extraction, and help directory assembly using Vitest 5.1.1 bench API.
 *
 * Run: pnpm run bench
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test, beforeAll, vi } from "vitest";
import { parseToolFilter as parseToolFilterImported } from "../../filtering/tool-filter.js";
import {
  TOOL_GROUPS as TOOL_GROUPS_IMPORTED,
  META_GROUPS as META_GROUPS_IMPORTED,
} from "../../filtering/tool-constants.js";
import { SystemDb } from "../../observability/system-db.js";
import { AuditLogger } from "../../audit/logger.js";
import { createAuditInterceptor } from "../../audit/interceptor.js";
import { extractJsonSchema as extractJsonSchemaImported } from "../../server/mcp-server/schema-extractor.js";
import { buildHelpDirectory as buildHelpDirectoryImported } from "../../server/mcp-server/resources.js";
import {
  estimateTokens as estimateTokensImported,
  estimateObjectTokens as estimateObjectTokensImported,
} from "../../utils/tokens.js";
import { ExecuteCodeSchema as ExecuteCodeSchemaImported } from "../../adapters/mysql/tools/codemode/schemas.js";
import { metrics as metricsImported } from "../../observability/metrics/index.js";
import { logger } from "../../utils/logger.js";

const localParseToolFilter = parseToolFilterImported;
const localToolGroups = TOOL_GROUPS_IMPORTED;
const localMetaGroups = META_GROUPS_IMPORTED;
const localExtractJsonSchema = extractJsonSchemaImported;
const localBuildHelpDirectory = buildHelpDirectoryImported;
const localEstimateTokens = estimateTokensImported;
const localEstimateObjectTokens = estimateObjectTokensImported;
const localExecuteCodeSchema = ExecuteCodeSchemaImported;
const localMetrics = metricsImported;

let benchSink: unknown;

describe("Tool Registration, Filtering & Observability Benchmarks", () => {
  beforeAll(() => {
    logger.setLevel("error");
  });

  test("parseToolFilter()", async ({ bench }) => {
    if (localParseToolFilter(undefined).enabledTools.size === 0) {
      throw new Error("parseToolFilter preflight failed");
    }

    await bench("no filter (all tools)", () => {
      benchSink = localParseToolFilter(undefined);
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench('simple meta-group ("starter")', () => {
      benchSink = localParseToolFilter("starter");
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("complex filter expression", () => {
      benchSink = localParseToolFilter(
        "starter,+text,+spatial,-mysql_drop_table,-mysql_drop_schema",
      );
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench('codemode-only filter ("codemode")', () => {
      benchSink = localParseToolFilter("codemode");
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("exclusion-mode filter (-cluster,-proxysql,...)", () => {
      benchSink = localParseToolFilter(
        "-cluster,-proxysql,-router,-shell,-docstore,-spatial",
      );
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("Lookup Operations & Help Directory", async ({ bench }) => {
    const allToolNames = new Set<string>();
    const toolToGroup = new Map<string, string>();
    for (const [group, tools] of Object.entries(localToolGroups)) {
      for (const tool of tools) {
        allToolNames.add(tool);
        toolToGroup.set(tool, group);
      }
    }
    const toolSummaries = Array.from(allToolNames, (name) => ({
      name,
      annotations: { readOnlyHint: name.includes("read") },
    }));
    const excludedSet = new Set<string>([
      ...localToolGroups.cluster,
      ...localToolGroups.proxysql,
    ]);

    await bench("Set.has() tool name check (x100)", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = allToolNames.has("mysql_read_query");
        benchSink = allToolNames.has("mysql_json_extract");
        benchSink = allToolNames.has("mysql_execute_code");
        benchSink = allToolNames.has("mysql_nonexistent_tool");
      }
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("Map.get() reverse lookup (tool -> group) x400", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = toolToGroup.get("mysql_read_query");
        benchSink = toolToGroup.get("mysql_json_extract");
        benchSink = toolToGroup.get("mysql_spatial_distance");
        benchSink = toolToGroup.get("mysql_execute_code");
      }
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("expand meta-group to tool set", () => {
      const groups = localMetaGroups["starter"];
      const tools = new Set<string>();
      for (const group of groups) {
        for (const tool of localToolGroups[group]) {
          tools.add(tool);
        }
      }
      benchSink = tools.size;
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("buildHelpDirectory() full catalog (cached)", () => {
      benchSink = localBuildHelpDirectory(allToolNames, toolSummaries);
    }).run({ iterations: 1000, warmupIterations: 10 });

    await bench("buildHelpDirectory() exclusion filter (cached)", () => {
      benchSink = localBuildHelpDirectory(allToolNames, toolSummaries, excludedSet);
    }).run({ iterations: 1000, warmupIterations: 10 });
  });

  test("Schema Extraction, Token Estimation & SystemDb/Audit Hot Paths", async ({
    bench,
  }) => {
    const samplePayload = {
      rows: Array.from({ length: 50 }, (_, i) => ({
        id: i,
        email: `user${String(i)}@example.com`,
        active: i % 2 === 0,
      })),
    };
    const sampleSql = "SELECT id, email FROM users WHERE active = 1 LIMIT 50";

    await bench("extractJsonSchema() cached Zod 4 schema (x100)", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = localExtractJsonSchema(localExecuteCodeSchema);
      }
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("estimateTokens() SQL string (x100)", () => {
      for (let i = 0; i < 100; i++) {
        benchSink = localEstimateTokens(sampleSql, "sql");
      }
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("estimateObjectTokens() 50-row object", () => {
      benchSink = localEstimateObjectTokens(samplePayload);
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("metrics.toPrometheus() render", () => {
      benchSink = localMetrics.toPrometheus();
    }).run({ iterations: 500, warmupIterations: 10 });

    const tmpDir = path.join(os.tmpdir(), `mysql-mcp-bench-${crypto.randomUUID()}`);
    const dbPath = path.join(tmpDir, "system.sqlite");
    const logPath = path.join(tmpDir, "audit.jsonl");

    const warmupDb = new SystemDb({ dbPath });
    await warmupDb.init();
    const rawDb = warmupDb.getDb();
    const ins = rawDb.prepare(
      "INSERT INTO audit_logs (timestamp, requestId, tool, category, scope, user, durationMs, success, tokenEstimate, completionTokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    rawDb.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        ins.run(
          "2026-12-01T00:00:00.000Z",
          `seed-${String(i)}`,
          "mysql_read_query",
          "read",
          "read",
          "bench",
          5,
          1,
          50,
          100,
        );
      }
    })();
    rawDb.pragma("optimize");
    warmupDb.close();

    const sysDb = new SystemDb({ dbPath });
    await sysDb.init();
    const auditLogger = new AuditLogger({
      enabled: true,
      logPath,
      redact: false,
      auditReads: true,
      maxSizeBytes: 10 * 1024 * 1024,
    });
    auditLogger.setSystemDb(sysDb);

    try {
      await bench("SystemDb warm init(), prune() & close()", async () => {
        const db = new SystemDb({ dbPath });
        await db.init();
        db.prune();
        db.close();
      }).run({ iterations: 25, warmupIterations: 3 });

      let seq = 0;
      const interceptorLogger = new AuditLogger({
        enabled: true,
        logPath: "stderr",
        redact: true,
        auditReads: true,
        backup: { enabled: false, maxPayloadBytes: 65536, maxAgeDays: 7, maxTotalBytes: 10 * 1024 * 1024, includeData: false },
      });
      const isolatedInterceptor = createAuditInterceptor(interceptorLogger);
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        await bench("AuditInterceptor.around() read query logging", async () => {
          seq += 1;
          const res = await isolatedInterceptor.around(
            "mysql_read_query",
            { query: "SELECT 1" },
            `req-${String(seq)}`,
            () => Promise.resolve({ success: true, rows: [{ ok: 1 }] }),
          );
          if (!res.success) {
            throw new Error("AuditInterceptor.around() failed");
          }
          benchSink = res;
        }).run({ iterations: 200, warmupIterations: 10 });
      } finally {
        await interceptorLogger.close();
        stderrSpy.mockRestore();
      }

      await auditLogger.flush();
      sysDb.getDb().pragma("wal_checkpoint(TRUNCATE)");

      let flushSeq = 0;
      await bench("AuditLogger.flush() 50-entry SQLite+JSONL batch", async () => {
        for (let i = 0; i < 50; i++) {
          flushSeq += 1;
          auditLogger.log({
            timestamp: "2026-12-01T00:00:00.000Z",
            requestId: `flush-${String(flushSeq)}`,
            tool: "mysql_read_query",
            category: "read",
            scope: "read",
            durationMs: 2,
            success: true,
            tokenEstimate: 25,
          });
        }
        await auditLogger.flush();
      }).run({ iterations: 50, warmupIterations: 5 });
    } finally {
      await auditLogger.close();
      sysDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    void benchSink;
  });
});
