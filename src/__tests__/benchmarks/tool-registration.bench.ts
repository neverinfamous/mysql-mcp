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
import { describe, test, beforeAll } from "vitest";
import { parseToolFilter } from "../../filtering/tool-filter.js";
import { TOOL_GROUPS, META_GROUPS } from "../../filtering/tool-constants.js";
import { SystemDb } from "../../observability/system-db.js";
import { AuditLogger } from "../../audit/logger.js";
import { createAuditInterceptor } from "../../audit/interceptor.js";
import { extractJsonSchema } from "../../server/mcp-server/schema-extractor.js";
import { buildHelpDirectory } from "../../server/mcp-server/resources.js";
import { estimateTokens, estimateObjectTokens } from "../../utils/tokens.js";
import { ExecuteCodeSchema } from "../../adapters/mysql/tools/codemode/schemas.js";
import { logger } from "../../utils/logger.js";

describe("Tool Registration, Filtering & Observability Benchmarks", () => {
  beforeAll(() => {
    logger.setLevel("error");
  });

  test("parseToolFilter()", async ({ bench }) => {
    await bench("no filter (all tools)", () => {
      parseToolFilter(undefined);
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench('simple meta-group ("starter")', () => {
      parseToolFilter("starter");
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("complex filter expression", () => {
      parseToolFilter(
        "starter,+text,+spatial,-mysql_drop_table,-mysql_drop_schema",
      );
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench('codemode-only filter ("codemode")', () => {
      parseToolFilter("codemode");
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("exclusion-mode filter (-cluster,-proxysql,...)", () => {
      parseToolFilter("-cluster,-proxysql,-router,-shell,-docstore,-spatial");
    }).run({ iterations: 2000, warmupIterations: 20 });
  });

  test("Lookup Operations & Help Directory", async ({ bench }) => {
    const allToolNames = new Set<string>();
    const toolToGroup = new Map<string, string>();
    for (const [group, tools] of Object.entries(TOOL_GROUPS)) {
      for (const tool of tools) {
        allToolNames.add(tool);
        toolToGroup.set(tool, group);
      }
    }
    const toolSummaries = Array.from(allToolNames, (name) => ({
      name,
      annotations: { readOnlyHint: name.includes("read") },
    }));

    await bench("Set.has() tool name check", () => {
      allToolNames.has("mysql_read_query");
      allToolNames.has("mysql_json_extract");
      allToolNames.has("mysql_execute_code");
      allToolNames.has("mysql_nonexistent_tool");
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("Map.get() reverse lookup (tool -> group) x4", () => {
      toolToGroup.get("mysql_read_query");
      toolToGroup.get("mysql_json_extract");
      toolToGroup.get("mysql_spatial_distance");
      toolToGroup.get("mysql_execute_code");
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("expand meta-group to tool set", () => {
      const groups = META_GROUPS["starter"];
      const tools = new Set<string>();
      for (const group of groups) {
        for (const tool of TOOL_GROUPS[group]) {
          tools.add(tool);
        }
      }
      void tools.size;
    }).run({ iterations: 2000, warmupIterations: 20 });

    await bench("buildHelpDirectory() full catalog", () => {
      void buildHelpDirectory(allToolNames, toolSummaries);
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

    await bench("extractJsonSchema() cached Zod 4 schema", () => {
      void extractJsonSchema(ExecuteCodeSchema);
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("estimateTokens() SQL string", () => {
      void estimateTokens(sampleSql, "sql");
    }).run({ iterations: 5000, warmupIterations: 50 });

    await bench("estimateObjectTokens() 50-row object", () => {
      void estimateObjectTokens(samplePayload);
    }).run({ iterations: 2000, warmupIterations: 20 });

    const tmpDir = path.join(os.tmpdir(), `mysql-mcp-bench-${crypto.randomUUID()}`);
    const dbPath = path.join(tmpDir, "system.sqlite");
    const logPath = path.join(tmpDir, "audit.jsonl");

    const warmupDb = new SystemDb({ dbPath });
    await warmupDb.init();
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
    const interceptor = createAuditInterceptor(auditLogger);

    try {
      await bench("SystemDb warm init() & close()", async () => {
        const db = new SystemDb({ dbPath });
        await db.init();
        db.prune();
        db.close();
      }).run({ iterations: 25, warmupIterations: 3 });

      let seq = 0;
      await bench("AuditInterceptor.around() read query logging", async () => {
        seq += 1;
        await interceptor.around(
          "mysql_read_query",
          { query: "SELECT 1" },
          `req-${String(seq)}`,
          () => Promise.resolve({ success: true, rows: [{ ok: 1 }] }),
        );
      }).run({ iterations: 500, warmupIterations: 20 });

      await auditLogger.flush();
    } finally {
      await auditLogger.close();
      sysDb.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
