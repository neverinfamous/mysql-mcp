import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MetricsRegistry } from "./metrics/index.js";
import { loadHistorical, loadHistoricalAsync } from "./metrics/historical/index.js";
import { ToolMetric, ResourceMetric, CacheMetric } from "./metrics/models.js";
import { SystemDb } from "./system-db.js";
import { startStdioMetricsServer } from "../server/mcp-server/transport-factory.js";
import type { McpServerConfig } from "../types/index.js";
import fs from "fs";
import os from "os";
import path from "path";
import crypto from "crypto";

describe("MetricsRegistry", () => {
  let registry: MetricsRegistry;

  beforeEach(() => {
    registry = new MetricsRegistry();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    registry.close();
  });

  it("should record tool execution metrics", () => {
    registry.recordToolCall("mysql_read_query", 150, true, 50);
    registry.recordToolCall("mysql_read_query", 250, true, 100);
    
    const summary = registry.getSummary();
    const tools = summary.tools as Record<string, { calls: number; errors: number; tokens: number }>;
    const toolMetrics = tools["mysql_read_query"];
    
    expect(toolMetrics).toBeDefined();
    expect(toolMetrics.calls).toBe(2);
    expect(toolMetrics.errors).toEqual({});
    expect(toolMetrics.tokens).toBe(150);
  });

  it("should handle error recordings", () => {
    registry.recordToolCall("mysql_write_query", 50, false, 0);
    
    const summary = registry.getSummary();
    const tools = summary.tools as Record<string, { calls: number; errors: number; tokens: number }>;
    expect(tools["mysql_write_query"].errors).toEqual({ unknown: 1 });
  });

  describe("SystemDb Integration", () => {
    let tmpDir: string;
    let dbPath: string;
    let systemDb: SystemDb;

    beforeEach(async () => {
      tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `mysql-mcp-metrics-${crypto.randomUUID()}-`),
      );
      dbPath = path.join(tmpDir, "metrics.sqlite");
      systemDb = new SystemDb({ dbPath });
      await systemDb.init();
      registry.setSystemDb(systemDb);
    });

    afterEach(() => {
      registry.close();
      systemDb.close();
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore EBUSY errors on Windows
      }
    });

    it("should flush metrics to SystemDb periodically", () => {
      registry.recordToolCall("test_tool", 100, true, 50);
      
      // Fast-forward 5 minutes + 2 seconds (startup deferral) to trigger interval
      vi.advanceTimersByTime(5 * 60 * 1000 + 2000);
      
      const db = systemDb.getDb();
      const rows = db.prepare("SELECT * FROM metrics_snapshots").all() as { tool: string; calls: number }[];
      expect(rows.length).toBeGreaterThan(0);
      
      const testToolSnapshot = rows.find(h => h.tool === "test_tool");
      expect(testToolSnapshot).toBeDefined();
      expect(testToolSnapshot?.calls).toBe(1);
    });

    it("should flush metrics on close", () => {
      registry.recordToolCall("flush_tool", 100, true, 50);
      
      registry.close();
      
      const db = systemDb.getDb();
      const rows = db.prepare("SELECT * FROM metrics_snapshots").all() as { tool: string; calls: number }[];
      const testToolSnapshot = rows.find(h => h.tool === "flush_tool");
      
      expect(testToolSnapshot).toBeDefined();
      expect(testToolSnapshot?.calls).toBe(1);
    });

    it("should persist and reload resource read_bytes in SystemDb", async () => {
      registry.recordResourceRead("mysql://tables", 2048);
      registry.close();

      const reloaded = new MetricsRegistry();
      try {
        reloaded.setSystemDb(systemDb);
        vi.advanceTimersByTime(2500);
        const prom = reloaded.toPrometheus();
        expect(prom).toContain('mysql_mcp_resource_read_bytes_total{resource="mysql://tables"} 2048');
      } finally {
        reloaded.close();
      }
    });
  });

  describe("JSONL fallback & stdio metrics server", () => {
    it("should apply error categories and preserve 'unknown' when db is null, and reload resource bytes", () => {
      vi.useRealTimers();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mysql-mcp-jsonl-${crypto.randomUUID()}-`));
      const logPath = path.join(tmpDir, "mcp-audit.jsonl");
      const prevAuditLogPath = process.env["AUDIT_LOG_PATH"];
      try {
        const lines = [
          JSON.stringify({
            timestamp: "2026-11-24T01:00:00.000Z",
            tool: "mysql_read_query",
            durationMs: 12,
            success: false,
            error: "unclassified failure",
            errorType: "unknown",
            errorCategory: "unknown",
            tokenEstimate: 10,
            completionTokens: 20,
          }),
          JSON.stringify({
            timestamp: "2026-11-24T01:00:01.000Z",
            tool: "mysql://schema",
            category: "resource",
            args: { bytes: 512 },
          }),
        ].join("\n") + "\n";
        fs.writeFileSync(logPath, lines, "utf8");
        process.env["AUDIT_LOG_PATH"] = logPath;

        const tools = new Map<string, ToolMetric>();
        const resources = new Map<string, ResourceMetric>();
        const cache = new CacheMetric();
        const jsonlState = {
          offset: 0,
          toolStats: new Map(),
          resourceStats: new Map(),
          poolStatsByPid: new Map(),
        };
        const fakeMemorySystemDb = {
          isMemoryDb: true,
          getDb: () => {
            throw new Error("no native sqlite");
          },
        } as unknown as SystemDb;

        loadHistorical(tools, resources, cache, jsonlState, fakeMemorySystemDb, { value: 0 });

        const toolMetric = tools.get("mysql_read_query");
        expect(toolMetric?.errors["unknown"]).toBe(1);
        expect(toolMetric?.errorCategories["unknown"]).toBe(1);
        expect(resources.get("mysql://schema")?.readBytes).toBe(512);
      } finally {
        if (prevAuditLogPath === undefined) {
          delete process.env["AUDIT_LOG_PATH"];
        } else {
          process.env["AUDIT_LOG_PATH"] = prevAuditLogPath;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("should serve Prometheus 0.0.4 Content-Type and validate Host header on stdio metrics server", async () => {
      vi.useRealTimers();
      const server = startStdioMetricsServer({
        name: "mysql-mcp-test",
        version: "1.0.0",
        transport: "stdio",
        host: "127.0.0.1",
        port: 0,
        metricsExport: "prometheus",
      } as McpServerConfig);

      try {
        await new Promise<void>((resolve) => {
          if (server.listening) resolve();
          else server.once("listening", () => resolve());
        });
        const addr = server.address();
        expect(addr && typeof addr === "object").toBe(true);
        const port = (addr as { port: number }).port;

        const okRes = await fetch(`http://127.0.0.1:${port}/metrics`);
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");

        const http = await import("node:http");
        const badHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: "127.0.0.1",
              port,
              path: "/metrics",
              method: "GET",
              headers: { Host: "evil.example:3000" },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode ?? 0));
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(badHostStatus).toBe(403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("should honor programmatic config.allowedHosts on stdio metrics server", async () => {
      vi.useRealTimers();
      const server = startStdioMetricsServer({
        name: "mysql-mcp-test",
        version: "1.0.0",
        transport: "stdio",
        host: "127.0.0.1",
        port: 0,
        metricsExport: "prometheus",
        allowedHosts: ["custom-metrics.local"],
      } as McpServerConfig);

      try {
        await new Promise<void>((resolve) => {
          if (server.listening) resolve();
          else server.once("listening", () => resolve());
        });
        const addr = server.address();
        expect(addr && typeof addr === "object").toBe(true);
        const port = (addr as { port: number }).port;

        const http = await import("node:http");
        const requestWithHost = (hostHeader: string): Promise<number> =>
          new Promise<number>((resolve, reject) => {
            const req = http.request(
              { host: "127.0.0.1", port, path: "/metrics", method: "GET", headers: { Host: hostHeader } },
              (res) => {
                res.resume();
                res.on("end", () => resolve(res.statusCode ?? 0));
              },
            );
            req.on("error", reject);
            req.end();
          });

        expect(await requestWithHost(`custom-metrics.local:${port}`)).toBe(200);
        expect(await requestWithHost(`127.0.0.1:${port}`)).toBe(403);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it("should load historical JSONL metrics when enableHistoricalJsonlSync is called without SystemDb", async () => {
      vi.useFakeTimers();
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `mysql-mcp-exporter-sync-${crypto.randomUUID()}-`));
      const logPath = path.join(tmpDir, "mcp-audit.jsonl");
      const prevAuditLogPath = process.env["AUDIT_LOG_PATH"];
      const isolatedRegistry = new MetricsRegistry();
      try {
        // No-op when AUDIT_LOG_PATH is unset
        delete process.env["AUDIT_LOG_PATH"];
        isolatedRegistry.enableHistoricalJsonlSync();
        await vi.advanceTimersByTimeAsync(2500);
        const initialTools = isolatedRegistry.getSummary().tools as Record<string, { calls: number }>;
        expect(initialTools["mysql_read_query"]?.calls).toBe(0);

        const lines = [
          JSON.stringify({
            timestamp: "2026-11-24T01:00:00.000Z",
            tool: "mysql_read_query",
            durationMs: 15,
            success: true,
            tokenEstimate: 42,
            completionTokens: 84,
          }),
          JSON.stringify({
            timestamp: "2026-11-24T01:00:01.000Z",
            tool: "mysql://tables",
            category: "resource",
            args: { bytes: 1024 },
          }),
        ].join("\n") + "\n";
        fs.writeFileSync(logPath, lines, "utf8");
        process.env["AUDIT_LOG_PATH"] = logPath;

        isolatedRegistry.enableHistoricalJsonlSync();
        await vi.advanceTimersByTimeAsync(2100);
        vi.useRealTimers();

        await vi.waitFor(() => {
          const prom = isolatedRegistry.toPrometheus();
          expect(prom).toContain('mysql_mcp_tool_calls_total{tool="mysql_read_query"} 1');
          expect(prom).toContain('gen_ai_usage_prompt_tokens_total{tool="mysql_read_query"} 42');
          expect(prom).toContain('mysql_mcp_resource_read_bytes_total{resource="mysql://tables"} 1024');
        }, { timeout: 2000 });

        // Resource-only JSONL update with empty tool rows still reports changed=true
        const resOnlyPath = path.join(tmpDir, "resource-only.jsonl");
        fs.writeFileSync(
          resOnlyPath,
          JSON.stringify({
            timestamp: "2026-11-24T01:00:02.000Z",
            tool: "mysql://schema",
            category: "resource",
            args: { bytes: 256 },
          }) + "\n",
          "utf8",
        );
        process.env["AUDIT_LOG_PATH"] = resOnlyPath;
        const resOnlyChanged = await loadHistoricalAsync(
          new Map(),
          new Map(),
          new CacheMetric(),
          { offset: 0, toolStats: new Map(), resourceStats: new Map(), poolStatsByPid: new Map() },
          null,
          { value: 0 },
        );
        expect(resOnlyChanged).toBe(true);
      } finally {
        isolatedRegistry.close();
        if (prevAuditLogPath === undefined) {
          delete process.env["AUDIT_LOG_PATH"];
        } else {
          process.env["AUDIT_LOG_PATH"] = prevAuditLogPath;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
