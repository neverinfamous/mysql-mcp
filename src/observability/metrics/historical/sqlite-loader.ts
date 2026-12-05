/**
 * mysql-mcp — Historical Metrics SQLite Loader
 *
 * Extracted from historical.ts for modularity.
 */

import type { Statement } from "better-sqlite3";
import type { SystemDb } from "../../system-db.js";
import { logger } from "../../../utils/logger.js";
import { findSuggestion, heuristicCategorize } from "../../../utils/error-suggestions.js";
import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { ToolMetric, ResourceMetric } from "../models.js";
import type { CacheMetric } from "../models.js";
import {
  SnapshotRowSchema,
  LiveRowSchema,
  PercentileRowSchema,
  CacheSnapshotRowSchema,
  ResourceSnapshotRowSchema,
} from "../types.js";

export interface LiveMetricRow {
  tool: string;
  live_calls: number;
  live_errors: number;
  live_tokens: number;
  live_completion_tokens: number;
  durations?: number[];
}

export interface LiveCategoryRow {
  tool: string;
  category?: string | undefined;
  cat_errors: number;
  type?: string | undefined;
}

export interface SnapshotBaselines {
  calls: Map<string, number>;
  errorCount: Map<string, number>;
  tokens: Map<string, number>;
  completionTokens: Map<string, number>;
  categories: Map<string, Record<string, number>>;
  errors: Map<string, Record<string, number>>;
}

export type SqliteDbHandle = NonNullable<ReturnType<SystemDb["getDb"]>>;

const SnapshotRowArraySchema = z.array(SnapshotRowSchema);
const LiveRowArraySchema = z.array(LiveRowSchema);
const LiveErrorRowArraySchema = z.array(
  z.object({ tool: z.string(), error: z.string().nullable(), cnt: z.number() }),
);
const ERROR_CLASSIFY_CACHE = new Map<string, { category: string; type: string }>();
const MAX_ERROR_CLASSIFY_CACHE = 2000;

function classifyErrorMessage(rawError: string): { category: string; type: string } {
  const key = rawError.length > 512 ? rawError.slice(0, 512) : rawError;
  const cached = ERROR_CLASSIFY_CACHE.get(key);
  if (cached !== undefined) return cached;
  const match = findSuggestion(key);
  const fallback = !match?.category || !match?.code ? heuristicCategorize(key) : undefined;
  const resolved = {
    category: match?.category ?? fallback?.category ?? "unknown",
    type: match?.code ?? fallback?.type ?? "unknown",
  };
  if (ERROR_CLASSIFY_CACHE.size >= MAX_ERROR_CLASSIFY_CACHE) {
    ERROR_CLASSIFY_CACHE.clear();
  }
  ERROR_CLASSIFY_CACHE.set(key, resolved);
  return resolved;
}
const PercentileRowArraySchema = z.array(PercentileRowSchema);
const CacheSnapshotRowArraySchema = z.array(CacheSnapshotRowSchema);
const ResourceSnapshotRowArraySchema = z.array(ResourceSnapshotRowSchema);

interface CachedLoaderStatements {
  snapshotsLatest: Statement<[]>;
  lastSnapshotTs: Statement<[]>;
  liveDeltas: Statement<[string]>;
  liveErrors: Statement<[string]>;
  percentiles: Statement<[]>;
  cacheLatest: Statement<[]>;
  resourceLatest: Statement<[]>;
}

const loaderStmtCache = new WeakMap<SqliteDbHandle, CachedLoaderStatements>();

function getLoaderStatements(db: SqliteDbHandle): CachedLoaderStatements {
  let cached = loaderStmtCache.get(db);
  if (cached) return cached;
  cached = {
    snapshotsLatest: db.prepare(
      `SELECT tool, calls as max_calls, errors as max_errors, tokens as max_tokens, completion_tokens as max_completion_tokens, p50, p95, p99, categories_json, errors_json
       FROM metrics_snapshots
       WHERE id IN (SELECT MAX(id) FROM metrics_snapshots GROUP BY tool)`,
    ),
    lastSnapshotTs: db.prepare("SELECT MAX(timestamp) as last_ts FROM metrics_snapshots"),
    liveDeltas: db.prepare(
      `SELECT tool,
              COUNT(*) as live_calls,
              SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) as live_errors,
              SUM(COALESCE(tokenEstimate, 0)) as live_tokens,
              SUM(COALESCE(completionTokens, 0)) as live_completion_tokens
       FROM audit_logs
       WHERE timestamp > ?
       GROUP BY tool`,
    ),
    liveErrors: db.prepare(
      "SELECT tool, error, COUNT(*) as cnt FROM audit_logs WHERE timestamp > ? AND success = 0 GROUP BY tool, error",
    ),
    percentiles: db.prepare(
      `WITH ranked AS (
        SELECT
          tool,
          durationMs,
          ROW_NUMBER() OVER (PARTITION BY tool ORDER BY durationMs) AS rn,
          COUNT(*) OVER (PARTITION BY tool) AS cnt
        FROM (SELECT tool, durationMs FROM audit_logs ORDER BY id DESC LIMIT 10000)
      )
      SELECT
        tool,
        MAX(CASE WHEN rn = MAX(1, CAST(cnt * 0.50 AS INTEGER)) THEN CAST(durationMs AS INTEGER) END) AS p50,
        MAX(CASE WHEN rn = MAX(1, CAST(cnt * 0.95 AS INTEGER)) THEN CAST(durationMs AS INTEGER) END) AS p95,
        MAX(CASE WHEN rn = MAX(1, CAST(cnt * 0.99 AS INTEGER)) THEN CAST(durationMs AS INTEGER) END) AS p99
      FROM ranked
      GROUP BY tool`,
    ),
    cacheLatest: db.prepare(
      `SELECT hits as max_hits, misses as max_misses
       FROM cache_metrics_snapshots
       WHERE id = (SELECT MAX(id) FROM cache_metrics_snapshots)`,
    ),
    resourceLatest: db.prepare(
      `SELECT uri, reads as max_reads, COALESCE(read_bytes, 0) as max_read_bytes
       FROM resource_metrics_snapshots
       WHERE id IN (SELECT MAX(id) FROM resource_metrics_snapshots GROUP BY uri)`,
    ),
  };
  loaderStmtCache.set(db, cached);
  return cached;
}

export function createEmptyBaselines(): SnapshotBaselines {
  return {
    calls: new Map<string, number>(),
    errorCount: new Map<string, number>(),
    tokens: new Map<string, number>(),
    completionTokens: new Map<string, number>(),
    categories: new Map<string, Record<string, number>>(),
    errors: new Map<string, Record<string, number>>(),
  };
}

function parseJsonCounts(
  raw: string | null | undefined,
  target: Record<string, number>,
): Record<string, number> | undefined {
  if (!raw) return undefined;
  try {
    const json: unknown = JSON.parse(raw);
    if (!isRecord(json)) return undefined;
    const parsed: Record<string, number> = {};
    for (const [k, count] of Object.entries(json)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
      if (typeof count === "number") {
        parsed[k] = count;
        const existing = Object.hasOwn(target, k) ? target[k] : undefined;
        const nextVal = Math.max(typeof existing === "number" ? existing : 0, count);
        target[k] = nextVal;
      }
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function applySnapshotBaselines(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
  baselines: SnapshotBaselines,
): void {
  const stmts = getLoaderStatements(db);
  const rows = stmts.snapshotsLatest.all();

  for (const row of SnapshotRowArraySchema.parse(rows)) {
    let metric = tools.get(row.tool);
    if (!metric) {
      metric = new ToolMetric();
      tools.set(row.tool, metric);
    }
    metric.calls = Math.max(metric.calls, row.max_calls);
    metric.errors["historical"] = Math.max(metric.errors["historical"] ?? 0, row.max_errors);
    metric.tokens = Math.max(metric.tokens, row.max_tokens);
    metric.completionTokens = Math.max(metric.completionTokens ?? 0, row.max_completion_tokens);
    metric.loaded_p50 = row.p50;
    metric.loaded_p95 = row.p95;
    metric.loaded_p99 = row.p99;

    baselines.calls.set(row.tool, row.max_calls);
    baselines.errorCount.set(row.tool, row.max_errors);
    baselines.tokens.set(row.tool, row.max_tokens);
    baselines.completionTokens.set(row.tool, row.max_completion_tokens);

    const catParsed = parseJsonCounts(row.categories_json, metric.errorCategories);
    if (catParsed) baselines.categories.set(row.tool, catParsed);

    const errParsed = parseJsonCounts(row.errors_json, metric.errors);
    if (errParsed) baselines.errors.set(row.tool, errParsed);
  }
}

function queryLiveAuditDeltas(db: SqliteDbHandle): {
  since: string;
  parsedLiveRows: LiveMetricRow[];
  parsedLiveCategoryRows: LiveCategoryRow[];
} {
  const stmts = getLoaderStatements(db);
  const lastSnapshotResult: unknown = stmts.lastSnapshotTs.get();
  const since =
    isRecord(lastSnapshotResult) && typeof lastSnapshotResult["last_ts"] === "string"
      ? lastSnapshotResult["last_ts"]
      : "1970-01-01T00:00:00.000Z";

  const liveRows = stmts.liveDeltas.all(since);
  const parsedLiveRows = LiveRowArraySchema.parse(liveRows);

  const liveErrorRows = LiveErrorRowArraySchema.parse(stmts.liveErrors.all(since));

  const parsedLiveCategoryRows: LiveCategoryRow[] = [];
  for (const row of liveErrorRows) {
    if (!row.error) continue;
    const { category, type } = classifyErrorMessage(row.error);
    parsedLiveCategoryRows.push({
      tool: row.tool,
      category,
      cat_errors: row.cnt,
      type,
    });
  }

  return { since, parsedLiveRows, parsedLiveCategoryRows };
}

/**
 * Load snapshot baselines and live SQLite deltas from metrics_snapshots and audit_logs.
 */
export function loadSqliteSnapshotsAndLive(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
): {
  parsedLiveRows: LiveMetricRow[];
  parsedLiveCategoryRows: LiveCategoryRow[];
  baselines: SnapshotBaselines;
  since: string;
} {
  const baselines = createEmptyBaselines();
  let parsedLiveRows: LiveMetricRow[] = [];
  let parsedLiveCategoryRows: LiveCategoryRow[] = [];
  let since = "1970-01-01T00:00:00.000Z";

  try {
    applySnapshotBaselines(db, tools, baselines);
    ({ since, parsedLiveRows, parsedLiveCategoryRows } = queryLiveAuditDeltas(db));
  } catch (err) {
    logger.warn("Failed to load historical metrics from SQLite", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return { parsedLiveRows, parsedLiveCategoryRows, baselines, since };
}

function refreshSqlitePercentiles(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
  lastPercentileUpdate: { value: number },
): void {
  const now = Date.now();
  if (now - lastPercentileUpdate.value <= 15_000) return;
  lastPercentileUpdate.value = now;

  const percentileRows = getLoaderStatements(db).percentiles.all();

  for (const row of PercentileRowArraySchema.parse(percentileRows)) {
    const metric = tools.get(row.tool);
    if (!metric || metric.hasLocalActivity()) continue;
    metric.loaded_p50 = row.p50 ?? 0;
    metric.loaded_p95 = row.p95 ?? 0;
    metric.loaded_p99 = row.p99 ?? 0;
  }
}

function loadSqliteAssetSnapshots(
  db: SqliteDbHandle,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
): void {
  const stmts = getLoaderStatements(db);
  const cacheRows = stmts.cacheLatest.all();
  const firstCache = CacheSnapshotRowArraySchema.parse(cacheRows)[0];
  if (firstCache) {
    cache.hits = Math.max(cache.hits, firstCache.max_hits);
    cache.misses = Math.max(cache.misses, firstCache.max_misses);
  }

  const resourceRows = stmts.resourceLatest.all();
  for (const row of ResourceSnapshotRowArraySchema.parse(resourceRows)) {
    let metric = resources.get(row.uri);
    if (!metric) {
      metric = new ResourceMetric();
      resources.set(row.uri, metric);
    }
    metric.reads = Math.max(metric.reads, row.max_reads);
    metric.readBytes = Math.max(metric.readBytes, row.max_read_bytes);
  }
}

/**
 * Load SQLite latency percentiles, cache snapshot counters, and resource read counts.
 */
export function loadSqlitePercentilesAndAssets(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  lastPercentileUpdate: { value: number },
  snapshotCount: number,
  liveCount: number,
  since: string,
): void {
  try {
    refreshSqlitePercentiles(db, tools, lastPercentileUpdate);
    logger.debug(
      `Loaded historical metrics for ${snapshotCount} tools` +
        (liveCount > 0 ? `, ${liveCount} with live audit data since ${since}` : ""),
    );
    loadSqliteAssetSnapshots(db, resources, cache);
  } catch (err) {
    logger.warn("Failed to load historical percentiles/cache metrics", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
