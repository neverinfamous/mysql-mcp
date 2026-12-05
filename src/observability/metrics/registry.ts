/**
 * mysql-mcp — Metrics Registry
 *
 * Central orchestrator for the observability metrics subsystem.
 * Owns all metric aggregator instances, manages SystemDb/AuditLogger
 * integration, and coordinates the historical sync + Prometheus export
 * pipeline.
 *
 * OTel integration: Records live observations using @opentelemetry/api
 * instruments obtained from the shared meter. When no MeterProvider is
 * registered (e.g., in the background exporter), all recordings are
 * automatic no-ops.
 */

import type { Statement, Transaction } from "better-sqlite3";
import type { SystemDb } from "../system-db.js";
import type { AuditLogger } from "../../audit/logger.js";
import { logger } from "../../utils/logger.js";
import { TOOL_GROUPS } from "../../filtering/tool-constants.js";
import type { Histogram, Counter } from "@opentelemetry/api";

import { ToolMetric, ResourceMetric, CacheMetric, RedisMetric } from "./models.js";
import type { JsonlState, PoolStats, MetricSummary, ResourceMetricSummary } from "./types.js";
import { loadHistorical } from "./historical.js";
import { formatPrometheus } from "./prometheus.js";
import { createOtelInstruments } from "./otel-instruments.js";

// ---------------------------------------------------------------------------
// MetricsRegistry
// ---------------------------------------------------------------------------

type SnapshotDbHandle = ReturnType<SystemDb["getDb"]>;

interface SnapshotWriteStatements {
  toolStmt: Statement<[string, string, number, number, number, number, number, number, number, string, string]>;
  cacheStmt: Statement<[string, number, number]>;
  resourceStmt: Statement<[string, string, number, number]>;
}

const snapshotStmtCache = new WeakMap<SnapshotDbHandle, SnapshotWriteStatements>();

function getSnapshotStatements(db: SnapshotDbHandle): SnapshotWriteStatements {
  let cached = snapshotStmtCache.get(db);
  if (cached) return cached;
  cached = {
    toolStmt: db.prepare(
      `INSERT INTO metrics_snapshots (timestamp, tool, calls, errors, p50, p95, p99, tokens, completion_tokens, categories_json, errors_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    cacheStmt: db.prepare(`INSERT INTO cache_metrics_snapshots (timestamp, hits, misses) VALUES (?, ?, ?)`),
    resourceStmt: db.prepare(`INSERT INTO resource_metrics_snapshots (timestamp, uri, reads, read_bytes) VALUES (?, ?, ?, ?)`),
  };
  snapshotStmtCache.set(db, cached);
  return cached;
}

export class MetricsRegistry {
  private tools = new Map<string, ToolMetric>();
  private resources = new Map<string, ResourceMetric>();
  private cache = new CacheMetric();
  private lastFlushedToolState = new Map<string, string>();
  private lastFlushedResourceState = new Map<string, string>();
  private lastFlushedCacheState = "";
  private lastPercentileUpdate = { value: 0 };
  private redis = new RedisMetric();
  private httpErrors: Record<string, number> = { "401": 0, "413": 0, "429": 0 };
  private httpRxBytes = 0;
  private httpTxBytes = 0;
  private jsonlState: JsonlState = {
    offset: 0,
    toolStats: new Map(),
    resourceStats: new Map(),
    poolStatsByPid: new Map(),
  };
  private systemDb: SystemDb | null = null;
  private auditLogger: AuditLogger | null = null;
  private syncDelayTimer: ReturnType<typeof setTimeout> | null = null;
  private historicalSyncTimer: ReturnType<typeof setInterval> | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private readonly startedAt = Date.now();
  private lastHistoricalLoadMs = 0;
  private poolStatsProvider: (() => PoolStats) | null = null;

  // OTel instruments (no-op when no MeterProvider is registered)
  private otelToolDuration: Histogram | null = null;
  private otelToolCalls: Counter | null = null;
  private otelTokenUsage: Counter | null = null;

  setPoolStatsProvider(fn: () => PoolStats): void {
    this.poolStatsProvider = fn;
  }

  constructor() {
    // Pre-register known resources so they emit 0 on startup.
    // This is required for Datadog's monotonic_diff to calculate the first increment (0 -> 1).
    const knownResources = [
      "mysql://help",
      "mysql://help/core",
      "mysql://help/codemode",
      "mysql://audit",
      "mysql://metrics",
      "mysql://schema",
      "mysql://tables",
      "mysql://variables",
      "mysql://status",
      "mysql://processlist",
      "mysql://pool",
      "mysql://capabilities",
      "mysql://health",
      "mysql://performance",
      "mysql://indexes",
      "mysql://replication",
      "mysql://innodb",
      "mysql://events",
      "mysql://sysschema",
      "mysql://locks",
      "mysql://cluster",
      "mysql://spatial",
      "mysql://docstore",
      "mysql://insights",
    ];
    for (const uri of knownResources) {
      this.resources.set(uri, new ResourceMetric());
    }

    // Pre-register all known tools so they emit 0 on startup.
    // Required for Datadog's monotonic_diff to calculate the first increment (0 -> 1).
    const knownTools = Object.values(TOOL_GROUPS).flat();
    for (const toolName of knownTools) {
      this.tools.set(toolName, new ToolMetric());
    }

    // Initialize OTel instruments lazily — safe to call even without a provider
    this.initOtelInstruments();
  }

  private initOtelInstruments(): void {
    const instruments = createOtelInstruments();
    this.otelToolDuration = instruments.toolDuration;
    this.otelToolCalls = instruments.toolCalls;
    this.otelTokenUsage = instruments.tokenUsage;
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
    if (this.syncDelayTimer) {
      clearTimeout(this.syncDelayTimer);
      this.syncDelayTimer = null;
    }
    // Defer the historical sync to ensure the MCP handshake completes first
    // without blocking the event loop during startup.
    this.syncDelayTimer = setTimeout(() => {
      this.syncDelayTimer = null;
      this.startHistoricalSync();
      this.startFlushTimer();
    }, 2000);
    this.syncDelayTimer.unref();
  }

  setAuditLogger(auditLogger: AuditLogger): void {
    this.auditLogger = auditLogger;
  }

  private startHistoricalSync(): void {
    this.runHistoricalLoad();

    if (this.historicalSyncTimer) {
      clearInterval(this.historicalSyncTimer);
    }
    this.historicalSyncTimer = setInterval(() => {
      this.runHistoricalLoad();
    }, 5000);
    this.historicalSyncTimer.unref();
  }

  private runHistoricalLoad(): void {
    this.lastHistoricalLoadMs = Date.now();
    loadHistorical(
      this.tools,
      this.resources,
      this.cache,
      this.jsonlState,
      this.systemDb,
      this.lastPercentileUpdate,
    );
  }

  private startFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(
      () => {
        this.flushToDb();
      },
      15 * 1000,
    );
    this.flushTimer.unref();
  }

  private writeSnapshots(timestamp: string): void {
    if (!this.systemDb) return;
    const db = this.systemDb.getDb();
    const { toolStmt, cacheStmt, resourceStmt } = getSnapshotStatements(db);
    const tx: Transaction<() => void> = db.transaction(() => {
      for (const [name, metric] of this.tools.entries()) {
        const summary = metric.getSummary();
        const totalErrors = Object.values(summary.errors).reduce((sum, val) => sum + val, 0);
        if (summary.calls === 0 && totalErrors === 0) continue;
        const catJson = JSON.stringify(metric.errorCategories);
        const errJson = JSON.stringify(metric.errors);
        const sig = `${String(summary.calls)}:${String(totalErrors)}:${String(summary.tokens)}:${catJson}:${errJson}`;
        if (this.lastFlushedToolState.get(name) === sig) continue;
        this.lastFlushedToolState.set(name, sig);
        toolStmt.run(
          timestamp,
          name,
          summary.calls,
          totalErrors,
          summary.p50,
          summary.p95,
          summary.p99,
          summary.tokens,
          summary.completionTokens,
          catJson,
          errJson,
        );
      }
      const cacheSummary = this.cache.getSummary();
      const cacheSig = `${String(cacheSummary.hits)}:${String(cacheSummary.misses)}`;
      if ((cacheSummary.hits > 0 || cacheSummary.misses > 0) && this.lastFlushedCacheState !== cacheSig) {
        this.lastFlushedCacheState = cacheSig;
        cacheStmt.run(timestamp, cacheSummary.hits, cacheSummary.misses);
      }
      for (const [uri, metric] of this.resources.entries()) {
        const summary = metric.getSummary();
        if (summary.reads === 0 && summary.readBytes === 0) continue;
        const resSig = `${String(summary.reads)}:${String(summary.readBytes)}`;
        if (this.lastFlushedResourceState.get(uri) === resSig) continue;
        this.lastFlushedResourceState.set(uri, resSig);
        resourceStmt.run(timestamp, uri, summary.reads, summary.readBytes);
      }
    });
    tx();
  }

  private flushToDb(): void {
    if (!this.systemDb) return;
    const hasLocalCalls = [...this.tools.values()].some((m) =>
      m.hasLocalActivity(),
    );
    const hasLocalResourceReads = [...this.resources.values()].some((m) =>
      m.hasLocalActivity(),
    );
    if (!hasLocalCalls && !hasLocalResourceReads) return;
    if (this.auditLogger && this.poolStatsProvider) {
      try {
        const poolStats = this.poolStatsProvider();
        this.auditLogger.log({
          timestamp: new Date().toISOString(),
          requestId: "pool",
          tool: "mysql://pool/stats",
          category: "resource",
          scope: "read",
          user: null,
          scopes: [],
          durationMs: 0,
          success: true,
          status: "info",
          args: {
            pid: process.pid,
            total: poolStats.total,
            active: poolStats.active,
            idle: poolStats.idle,
            waiting: poolStats.waiting,
            totalQueries: poolStats.totalQueries,
          },
        });
      } catch (err) {
        logger.warn("Failed to log pool stats", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    try {
      this.writeSnapshots(new Date().toISOString());
    } catch (err) {
      logger.warn("Failed to flush metrics to db", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  close(): void {
    if (this.syncDelayTimer) {
      clearTimeout(this.syncDelayTimer);
      this.syncDelayTimer = null;
    }
    if (this.historicalSyncTimer) {
      clearInterval(this.historicalSyncTimer);
      this.historicalSyncTimer = null;
    }
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushToDb();
    this.systemDb = null;
    this.auditLogger = null;
  }

  recordToolCall(
    toolName: string,
    durationMs: number,
    success: boolean,
    tokens = 0,
    completionTokens = 0,
    errorType?: string,
    errorCategory?: string,
  ): void {
    let metric = this.tools.get(toolName);
    if (!metric) {
      metric = new ToolMetric();
      this.tools.set(toolName, metric);
    }
    metric.record(durationMs, success, tokens, completionTokens, errorType, errorCategory);

    const attributes = { tool: toolName, success: String(success) };
    this.otelToolDuration?.record(durationMs / 1000, attributes);
    this.otelToolCalls?.add(1, attributes);
    if (tokens > 0) {
      this.otelTokenUsage?.add(tokens, { tool: toolName });
    }
  }

  recordResourceRead(uri: string, bytes = 0): void {
    let metric = this.resources.get(uri);
    if (!metric) {
      metric = new ResourceMetric();
      this.resources.set(uri, metric);
    }
    metric.record(bytes);

    if (this.auditLogger) {
      this.auditLogger.log({
        timestamp: new Date().toISOString(),
        requestId: "resource",
        tool: uri,
        category: "resource",
        scope: "read",
        user: null,
        scopes: [],
        durationMs: 0,
        success: true,
        status: "info",
        ...(bytes > 0 ? { args: { bytes } } : {}),
      });
    }
  }

  recordCacheHit(): void {
    this.cache.recordHit();
    if (!this.systemDb && this.auditLogger) {
      this.auditLogger.log({
        timestamp: new Date().toISOString(),
        requestId: "cache",
        tool: "mysql://cache/hit",
        category: "resource",
        scope: "read",
        user: null,
        scopes: [],
        durationMs: 0,
        success: true,
        status: "info",
      });
    }
  }

  recordCacheMiss(): void {
    this.cache.recordMiss();
    if (!this.systemDb && this.auditLogger) {
      this.auditLogger.log({
        timestamp: new Date().toISOString(),
        requestId: "cache",
        tool: "mysql://cache/miss",
        category: "resource",
        scope: "read",
        user: null,
        scopes: [],
        durationMs: 0,
        success: true,
        status: "info",
      });
    }
  }

  setCacheItems(items: number): void {
    this.cache.items = items;
  }

  recordCacheEviction(): void {
    this.cache.evictions++;
  }

  recordRedisRateLimitExceeded(): void {
    this.redis.recordRateLimitExceeded();
  }

  recordRedisFallback(): void {
    this.redis.recordFallback();
  }

  recordRedisLuaEvalLatency(durationMs: number): void {
    this.redis.recordLuaEvalLatency(durationMs);
  }

  setRedisConnected(state: boolean): void {
    this.redis.setConnected(state);
  }

  recordHttpError(statusCode: number): void {
    const key = String(statusCode);
    this.httpErrors[key] = (this.httpErrors[key] ?? 0) + 1;
  }

  recordHttpTransportBytes(rx: number, tx: number): void {
    this.httpRxBytes += rx;
    this.httpTxBytes += tx;
  }

  // ---------------------------------------------------------------------------
  // Query Methods
  // ---------------------------------------------------------------------------

  getSummary(): Record<string, unknown> {
    const toolsSummary: Record<string, MetricSummary> = {};
    for (const [name, metric] of this.tools.entries()) {
      toolsSummary[name] = metric.getSummary();
    }

    const resourcesSummary: Record<string, ResourceMetricSummary> = {};
    for (const [uri, metric] of this.resources.entries()) {
      resourcesSummary[uri] = metric.getSummary();
    }

    return {
      tools: toolsSummary,
      resources: resourcesSummary,
      cache: this.cache.getSummary(),
      redis: this.redis.getSummary(),
      timestamp: new Date().toISOString(),
    };
  }

  toPrometheus(): string {
    // Throttle synchronous SQLite/JSONL reloads on rapid /metrics scrapes
    if (Date.now() - this.lastHistoricalLoadMs >= 2000) {
      this.runHistoricalLoad();
    }

    return formatPrometheus(
      this.tools,
      this.resources,
      this.cache,
      this.redis,
      this.httpErrors,
      this.httpRxBytes,
      this.httpTxBytes,
      this.poolStatsProvider,
      this.jsonlState.poolStatsByPid,
      this.startedAt,
    );
  }
}

// Global singleton
export const metrics = new MetricsRegistry();
