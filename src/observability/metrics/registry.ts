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
import { getAuditJsonlPath, loadHistoricalAsync } from "./historical/index.js";
import { acknowledgeLocalSnapshotWrite } from "./historical/sqlite-loader.js";
import {
  formatPrometheusHttpBlock,
  formatPrometheusPrefix,
  formatPrometheusRuntimeBlocks,
} from "./prometheus.js";
import { createOtelInstruments, recordToolOtelMetrics } from "./otel-instruments.js";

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

function maxRowId(current: number, runRes: unknown): number {
  if (runRes !== null && typeof runRes === "object" && "lastInsertRowid" in runRes) {
    const rowId = Number(runRes.lastInsertRowid);
    if (rowId > current) return rowId;
  }
  return current;
}

export class MetricsRegistry {
  private tools = new Map<string, ToolMetric>();
  private resources = new Map<string, ResourceMetric>();
  private cache = new CacheMetric();
  private lastFlushedToolVersion = new Map<string, number>();
  private lastFlushedResourceVersion = new Map<string, number>();
  private lastFlushedCacheVersion = -1;
  private localActivityVersion = 0;
  private lastFlushedActivityVersion = -1;
  private lastLoggedActivityVersion = -1;
  private lastLoggedPoolStatsSig = "";
  private historicalLoadInFlight = false;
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
  private poolStatsProvider: (() => PoolStats) | null = null;
  private promPrefixCache: string | null = null;
  private promHttpCache: string | null = null;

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
      "mysql://help", "mysql://help/core", "mysql://help/codemode", "mysql://audit",
      "mysql://metrics", "mysql://schema", "mysql://tables", "mysql://variables",
      "mysql://status", "mysql://processlist", "mysql://pool", "mysql://capabilities",
      "mysql://health", "mysql://performance", "mysql://indexes", "mysql://replication",
      "mysql://innodb", "mysql://events", "mysql://sysschema", "mysql://locks",
      "mysql://cluster", "mysql://spatial", "mysql://docstore", "mysql://insights",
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

  private scheduleDeferredSync(includeFlush: boolean): void {
    if (this.syncDelayTimer) clearTimeout(this.syncDelayTimer);
    this.syncDelayTimer = setTimeout(() => {
      this.syncDelayTimer = null;
      this.startHistoricalSync();
      if (includeFlush) this.startFlushTimer();
    }, 2000);
    this.syncDelayTimer.unref();
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
    if (systemDb.isMemoryDb) {
      if (this.syncDelayTimer) {
        clearTimeout(this.syncDelayTimer);
        this.syncDelayTimer = null;
      }
      return;
    }
    this.scheduleDeferredSync(true);
  }

  enableHistoricalJsonlSync(): void {
    if ((this.systemDb !== null && !this.systemDb.isMemoryDb) || getAuditJsonlPath() === undefined) return;
    this.scheduleDeferredSync(false);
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
    if (this.historicalLoadInFlight) return;
    this.historicalLoadInFlight = true;
    void loadHistoricalAsync(
      this.tools,
      this.resources,
      this.cache,
      this.jsonlState,
      this.systemDb,
      this.lastPercentileUpdate,
    )
      .then((changed) => {
        if (changed) {
          this.promPrefixCache = null;
        }
      })
      .finally(() => {
        this.historicalLoadInFlight = false;
      });
  }

  private startFlushTimer(): void {
    if (this.flushTimer) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => this.flushToDb(), 15_000);
    this.flushTimer.unref();
  }

  private writeSnapshots(timestamp: string): void {
    if (!this.systemDb) return;
    const db = this.systemDb.getDb();
    const { toolStmt, cacheStmt, resourceStmt } = getSnapshotStatements(db);
    const tx: Transaction<() => void> = db.transaction(() => {
      let maxSnapshotId = 0;
      let maxCacheId = 0;
      let maxResourceId = 0;
      for (const [name, metric] of this.tools.entries()) {
        if (this.lastFlushedToolVersion.get(name) === metric.version) continue;
        const summary = metric.getSummary();
        const totalErrors = Object.values(summary.errors).reduce((sum, val) => sum + val, 0);
        if (summary.calls === 0 && totalErrors === 0) {
          this.lastFlushedToolVersion.set(name, metric.version);
          continue;
        }
        this.lastFlushedToolVersion.set(name, metric.version);
        const catJson = JSON.stringify(metric.errorCategories);
        const errJson = JSON.stringify(metric.errors);
        maxSnapshotId = maxRowId(maxSnapshotId, toolStmt.run(
          timestamp, name, summary.calls, totalErrors,
          summary.p50, summary.p95, summary.p99,
          summary.tokens, summary.completionTokens, catJson, errJson,
        ));
      }
      if (this.lastFlushedCacheVersion !== this.cache.version) {
        this.lastFlushedCacheVersion = this.cache.version;
        const cacheSummary = this.cache.getSummary();
        if (cacheSummary.hits > 0 || cacheSummary.misses > 0) {
          maxCacheId = maxRowId(maxCacheId, cacheStmt.run(timestamp, cacheSummary.hits, cacheSummary.misses));
        }
      }
      for (const [uri, metric] of this.resources.entries()) {
        if (this.lastFlushedResourceVersion.get(uri) === metric.version) continue;
        const summary = metric.getSummary();
        this.lastFlushedResourceVersion.set(uri, metric.version);
        if (summary.reads === 0 && summary.readBytes === 0) continue;
        maxResourceId = maxRowId(maxResourceId, resourceStmt.run(timestamp, uri, summary.reads, summary.readBytes));
      }
      if (maxSnapshotId > 0 || maxCacheId > 0 || maxResourceId > 0) {
        acknowledgeLocalSnapshotWrite(db, this.tools, maxSnapshotId, this.resources, maxCacheId, maxResourceId);
      }
    });
    tx();
  }

  private flushToDb(): void {
    if (!this.systemDb) return;
    if (this.localActivityVersion === 0) return;

    const activityChanged = this.localActivityVersion !== this.lastLoggedActivityVersion;
    if (this.auditLogger && this.poolStatsProvider) {
      try {
        const poolStats = this.poolStatsProvider();
        const poolSig = `${String(poolStats.total)}:${String(poolStats.active)}:${String(poolStats.idle)}:${String(poolStats.waiting)}:${String(poolStats.totalQueries)}`;
        if (activityChanged || poolSig !== this.lastLoggedPoolStatsSig) {
          this.lastLoggedActivityVersion = this.localActivityVersion;
          this.lastLoggedPoolStatsSig = poolSig;
          this.auditLogger.log({
            timestamp: new Date().toISOString(), requestId: "pool", tool: "mysql://pool/stats",
            category: "resource", scope: "read", user: null, scopes: [], durationMs: 0,
            success: true, status: "info",
            args: {
              pid: process.pid, total: poolStats.total, active: poolStats.active,
              idle: poolStats.idle, waiting: poolStats.waiting, totalQueries: poolStats.totalQueries,
            },
          });
        }
      } catch (err) {
        logger.warn("Failed to log pool stats", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (this.localActivityVersion === this.lastFlushedActivityVersion) return;
    this.lastFlushedActivityVersion = this.localActivityVersion;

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
    this.localActivityVersion++;
    this.promPrefixCache = null;

    recordToolOtelMetrics(
      { toolDuration: this.otelToolDuration, toolCalls: this.otelToolCalls, tokenUsage: this.otelTokenUsage },
      toolName,
      durationMs,
      success,
      tokens,
    );
  }

  recordResourceRead(uri: string, bytes = 0): void {
    let metric = this.resources.get(uri);
    if (!metric) {
      metric = new ResourceMetric();
      this.resources.set(uri, metric);
    }
    metric.record(bytes);
    this.localActivityVersion++;
    this.promPrefixCache = null;

    if (this.auditLogger && (!this.systemDb || this.auditLogger.config.auditReads)) {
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

  private lastCacheAuditMs = 0;

  recordCacheHit(): void {
    this.cache.recordHit();
    this.localActivityVersion++;
    this.promPrefixCache = null;
    if (!this.systemDb && this.auditLogger) {
      const now = Date.now();
      if (this.lastCacheAuditMs === 0 || now - this.lastCacheAuditMs >= 60_000) {
        this.lastCacheAuditMs = now;
        this.auditLogger.log({
          timestamp: new Date(now).toISOString(),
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
  }

  recordCacheMiss(): void {
    this.cache.recordMiss();
    this.localActivityVersion++;
    this.promPrefixCache = null;
    if (!this.systemDb && this.auditLogger) {
      const now = Date.now();
      if (this.lastCacheAuditMs === 0 || now - this.lastCacheAuditMs >= 60_000) {
        this.lastCacheAuditMs = now;
        this.auditLogger.log({
          timestamp: new Date(now).toISOString(),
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
  }

  setCacheItems(items: number): void {
    this.cache.items = items;
    this.promPrefixCache = null;
  }

  recordCacheEviction(): void {
    this.cache.evictions++;
    this.promPrefixCache = null;
  }

  recordRedisRateLimitExceeded(): void {
    this.redis.recordRateLimitExceeded();
    this.promPrefixCache = null;
  }

  recordRedisFallback(): void {
    this.redis.recordFallback();
    this.promPrefixCache = null;
  }

  recordRedisLuaEvalLatency(durationMs: number): void {
    this.redis.recordLuaEvalLatency(durationMs);
    this.promPrefixCache = null;
  }

  setRedisConnected(state: boolean): void {
    this.redis.setConnected(state);
    this.promPrefixCache = null;
  }

  recordHttpError(statusCode: number): void {
    const key = String(statusCode);
    this.httpErrors[key] = (this.httpErrors[key] ?? 0) + 1;
    this.promHttpCache = null;
  }

  recordHttpTransportBytes(rx: number, tx: number): void {
    this.httpRxBytes += rx;
    this.httpTxBytes += tx;
    this.promHttpCache = null;
  }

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
    this.promPrefixCache ??= formatPrometheusPrefix(this.tools, this.resources, this.cache, this.redis);
    this.promHttpCache ??= formatPrometheusHttpBlock(this.httpErrors, this.httpRxBytes, this.httpTxBytes);
    return this.promPrefixCache + "\n" + formatPrometheusRuntimeBlocks(
      this.promHttpCache, this.poolStatsProvider, this.jsonlState.poolStatsByPid, this.startedAt,
    );
  }
}

// Global singleton
export const metrics = new MetricsRegistry();
