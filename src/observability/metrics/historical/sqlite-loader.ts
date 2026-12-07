/**
 * mysql-mcp — Historical Metrics SQLite Loader
 *
 * Extracted from historical.ts for modularity.
 */

import type { Statement } from "better-sqlite3";
import type { SystemDb } from "../../system-db.js";
import { logger } from "../../../utils/logger.js";
import { classifyErrorMessage } from "../../../utils/error-suggestions.js";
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
const watermarkStmtCache = new WeakMap<SqliteDbHandle, Statement<[]>>();

interface DbWatermarks {
  snapshotId: number;
  auditId: number;
  cacheId: number;
  resourceId: number;
  since: string;
  baselines: SnapshotBaselines;
}

export type DbWatermarkSnapshot = Omit<DbWatermarks, "since" | "baselines">;

const toolWatermarksCache = new WeakMap<
  Map<string, ToolMetric>,
  WeakMap<SqliteDbHandle, DbWatermarks>
>();
const assetWatermarksCache = new WeakMap<
  Map<string, ResourceMetric>,
  WeakMap<SqliteDbHandle, { auditId: number; cacheId: number; resourceId: number }>
>();

function readDbWatermarks(db: SqliteDbHandle): DbWatermarkSnapshot | null {
  try {
    let stmt = watermarkStmtCache.get(db);
    if (!stmt) {
      stmt = db.prepare(
        `SELECT
          (SELECT COALESCE(MAX(id), 0) FROM metrics_snapshots) AS snap_id,
          (SELECT COALESCE(MAX(id), 0) FROM audit_logs) AS audit_id,
          (SELECT COALESCE(MAX(id), 0) FROM cache_metrics_snapshots) AS cache_id,
          (SELECT COALESCE(MAX(id), 0) FROM resource_metrics_snapshots) AS res_id`,
      );
      watermarkStmtCache.set(db, stmt);
    }
    const raw: unknown = stmt.get();
    if (
      !isRecord(raw) ||
      typeof raw["snap_id"] !== "number" ||
      typeof raw["audit_id"] !== "number" ||
      typeof raw["cache_id"] !== "number" ||
      typeof raw["res_id"] !== "number"
    ) {
      return null;
    }
    return {
      snapshotId: raw["snap_id"],
      auditId: raw["audit_id"],
      cacheId: raw["cache_id"],
      resourceId: raw["res_id"],
    };
  } catch {
    return null;
  }
}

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
       WHERE timestamp > ? AND (category IS NULL OR category != 'resource')
       GROUP BY tool`,
    ),
    liveErrors: db.prepare(
      "SELECT tool, error, COUNT(*) as cnt FROM audit_logs WHERE timestamp > ? AND success = 0 AND (category IS NULL OR category != 'resource') GROUP BY tool, error",
    ),
    percentiles: db.prepare(
      `WITH ranked AS (
        SELECT
          tool,
          durationMs,
          ROW_NUMBER() OVER (PARTITION BY tool ORDER BY durationMs) AS rn,
          COUNT(*) OVER (PARTITION BY tool) AS cnt
        FROM (SELECT tool, durationMs FROM audit_logs WHERE (category IS NULL OR category != 'resource') ORDER BY id DESC LIMIT 10000)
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
    if (row.max_errors > 0) {
      metric.errors["historical"] = Math.max(metric.errors["historical"] ?? 0, row.max_errors);
    }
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

function queryLiveAuditDeltas(
  db: SqliteDbHandle,
  cachedSince?: string,
): {
  since: string;
  parsedLiveRows: LiveMetricRow[];
  parsedLiveCategoryRows: LiveCategoryRow[];
} {
  const stmts = getLoaderStatements(db);
  let since: string;
  if (cachedSince !== undefined) {
    since = cachedSince;
  } else {
    const lastSnapshotResult: unknown = stmts.lastSnapshotTs.get();
    since =
      isRecord(lastSnapshotResult) && typeof lastSnapshotResult["last_ts"] === "string"
        ? lastSnapshotResult["last_ts"]
        : "1970-01-01T00:00:00.000Z";
  }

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
  changed: boolean;
  isIncrementalAudit: boolean;
  watermarks: DbWatermarkSnapshot | null;
} {
  let baselines = createEmptyBaselines();
  let parsedLiveRows: LiveMetricRow[] = [];
  let parsedLiveCategoryRows: LiveCategoryRow[] = [];
  let since = "1970-01-01T00:00:00.000Z";
  let changed = true;
  let isIncrementalAudit = false;
  let watermarks: DbWatermarkSnapshot | null = null;

  try {
    // [INVARIANT]: Prepare the 7 core statements first so unit test mock call sequences stay aligned.
    getLoaderStatements(db);
    watermarks = readDbWatermarks(db);
    let dbMap = toolWatermarksCache.get(tools);
    const prev = watermarks !== null ? dbMap?.get(db) : undefined;
    if (
      watermarks !== null &&
      prev?.snapshotId === watermarks.snapshotId &&
      prev.auditId === watermarks.auditId
    ) {
      return {
        parsedLiveRows, parsedLiveCategoryRows, baselines: prev.baselines,
        since: prev.since, changed: false, isIncrementalAudit: false, watermarks,
      };
    }

    if (watermarks !== null && prev?.snapshotId === watermarks.snapshotId) {
      isIncrementalAudit = true;
      baselines = prev.baselines;
      ({ since, parsedLiveRows, parsedLiveCategoryRows } = queryLiveAuditDeltas(db, prev.since));
    } else {
      applySnapshotBaselines(db, tools, baselines);
      ({ since, parsedLiveRows, parsedLiveCategoryRows } = queryLiveAuditDeltas(db));
    }

    if (watermarks !== null) {
      if (!dbMap) {
        dbMap = new WeakMap<SqliteDbHandle, DbWatermarks>();
        toolWatermarksCache.set(tools, dbMap);
      }
      dbMap.set(db, { ...watermarks, since, baselines });
    }
    changed = !isIncrementalAudit || parsedLiveRows.length > 0 || parsedLiveCategoryRows.length > 0;
  } catch (err) {
    logger.warn("Failed to load historical metrics from SQLite", { error: err instanceof Error ? err.message : String(err) });
  }

  return { parsedLiveRows, parsedLiveCategoryRows, baselines, since, changed, isIncrementalAudit, watermarks };
}

export function acknowledgeLocalSnapshotWrite(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
  newSnapshotId: number,
  resources?: Map<string, ResourceMetric>,
  newCacheId = 0,
  newResourceId = 0,
): void {
  const prevTools = toolWatermarksCache.get(tools)?.get(db);
  if (prevTools !== undefined && newSnapshotId > prevTools.snapshotId) {
    prevTools.snapshotId = newSnapshotId;
  }
  const prevAssets = resources !== undefined ? assetWatermarksCache.get(resources)?.get(db) : undefined;
  if (prevAssets !== undefined) {
    if (newCacheId > prevAssets.cacheId) prevAssets.cacheId = newCacheId;
    if (newResourceId > prevAssets.resourceId) prevAssets.resourceId = newResourceId;
  }
}

function hasToolNeedingPercentiles(
  tools: Map<string, ToolMetric>,
  liveToolNames: ReadonlySet<string> | null,
): boolean {
  if (liveToolNames !== null) {
    for (const toolName of liveToolNames) {
      const metric = tools.get(toolName);
      if (metric && !metric.hasLocalActivity() && metric.calls > 0) return true;
    }
    return false;
  }
  for (const metric of tools.values()) {
    if (!metric.hasLocalActivity() && metric.calls > 0) return true;
  }
  return false;
}

function refreshSqlitePercentiles(
  db: SqliteDbHandle,
  tools: Map<string, ToolMetric>,
  lastPercentileUpdate: { value: number },
  liveToolNames: ReadonlySet<string> | null,
): boolean {
  const now = Date.now();
  if (now - lastPercentileUpdate.value <= 15_000) return false;
  if (!hasToolNeedingPercentiles(tools, lastPercentileUpdate.value > 0 ? liveToolNames : null)) {
    return false;
  }
  lastPercentileUpdate.value = now;

  const percentileRows = getLoaderStatements(db).percentiles.all();

  for (const row of PercentileRowArraySchema.parse(percentileRows)) {
    const metric = tools.get(row.tool);
    if (!metric || metric.hasLocalActivity()) continue;
    metric.loaded_p50 = row.p50 ?? 0;
    metric.loaded_p95 = row.p95 ?? 0;
    metric.loaded_p99 = row.p99 ?? 0;
  }
  return true;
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
  preloadedWatermarks?: DbWatermarkSnapshot | null,
  liveToolNames: ReadonlySet<string> | null = null,
): boolean {
  let assetOrPercentileChanged = false;
  try {
    getLoaderStatements(db);
    const wm =
      preloadedWatermarks !== undefined ? preloadedWatermarks : readDbWatermarks(db);
    let resMap = assetWatermarksCache.get(resources);
    const prev = wm !== null ? resMap?.get(db) : undefined;

    const auditChanged = wm === null || prev?.auditId !== wm.auditId;
    const assetsChanged =
      wm === null ||
      prev?.cacheId !== wm.cacheId ||
      prev?.resourceId !== wm.resourceId;

    if (auditChanged && refreshSqlitePercentiles(db, tools, lastPercentileUpdate, liveToolNames)) {
      assetOrPercentileChanged = true;
    }
    if (logger.isLevelEnabled("debug") && (auditChanged || assetsChanged)) {
      logger.debug(
        `Loaded historical metrics for ${snapshotCount} tools` +
          (liveCount > 0 ? `, ${liveCount} with live audit data since ${since}` : ""),
      );
    }
    if (assetsChanged) {
      loadSqliteAssetSnapshots(db, resources, cache);
      assetOrPercentileChanged = true;
    }
    if (wm !== null) {
      if (!resMap) {
        resMap = new WeakMap();
        assetWatermarksCache.set(resources, resMap);
      }
      resMap.set(db, { auditId: wm.auditId, cacheId: wm.cacheId, resourceId: wm.resourceId });
    }
  } catch (err) {
    logger.warn("Failed to load historical percentiles/cache metrics", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return assetOrPercentileChanged;
}
