/**
 * mysql-mcp — Historical Metrics Loader Orchestrator
 *
 * Bridges IDE stdio telemetry (SQLite / mcp-audit.jsonl) and the
 * Prometheus /metrics exporter without exceeding 100L.
 */

import type { SystemDb } from "../../system-db.js";
import type { ToolMetric, ResourceMetric, CacheMetric } from "../models.js";
import type { JsonlState } from "../types.js";
import {
  createEmptyBaselines,
  loadSqlitePercentilesAndAssets,
  loadSqliteSnapshotsAndLive,
} from "./sqlite-loader.js";
import type {
  LiveMetricRow,
  SnapshotBaselines,
  SqliteDbHandle,
} from "./sqlite-loader.js";
import { getAuditJsonlPath, loadJsonlFallback, loadJsonlFallbackAsync } from "./jsonl-loader.js";
export { getAuditJsonlPath } from "./jsonl-loader.js";
import { applyCategoryDeltas, applyLiveDeltas } from "./delta-merger.js";

/**
 * Load historical SQLite metrics synchronously and run async JSONL fallback when applicable.
 */
export async function loadHistoricalAsync(
  tools: Map<string, ToolMetric>,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  jsonlState: JsonlState,
  systemDb: SystemDb | null,
  lastPercentileUpdate: { value: number },
): Promise<boolean> {
  if (!systemDb && getAuditJsonlPath() === undefined) return false;

  const isMemoryDb = systemDb?.isMemoryDb ?? false;
  let db: SqliteDbHandle | null = null;
  if (systemDb && !isMemoryDb) {
    try {
      db = systemDb.getDb();
    } catch {
      // db remains null if native bindings fail to initialize
    }
  }

  let parsedLiveRows: LiveMetricRow[] = [];
  let baselines: SnapshotBaselines = createEmptyBaselines();
  let since = "1970-01-01T00:00:00.000Z";
  let changed = false;

  if (db) {
    const sqliteData = loadSqliteSnapshotsAndLive(db, tools);
    parsedLiveRows = sqliteData.parsedLiveRows;
    baselines = sqliteData.baselines;
    since = sqliteData.since;
    if (sqliteData.changed) {
      applyLiveDeltas(parsedLiveRows, tools, baselines);
      applyCategoryDeltas(sqliteData.parsedLiveCategoryRows, tools, baselines);
      changed = true;
    }
    const liveToolNames = sqliteData.isIncrementalAudit
      ? new Set(parsedLiveRows.map((row) => row.tool))
      : null;
    if (
      loadSqlitePercentilesAndAssets(
        db,
        tools,
        resources,
        cache,
        lastPercentileUpdate,
        baselines.calls.size,
        parsedLiveRows.length,
        since,
        sqliteData.watermarks,
        liveToolNames,
      )
    ) {
      changed = true;
    }
  }

  if (parsedLiveRows.length === 0 && (db === null || isMemoryDb)) {
    const fallback = await loadJsonlFallbackAsync(jsonlState, resources, cache, since);
    if (fallback.liveRows.length > 0 && (fallback.consumed || tools.size === 0)) {
      applyLiveDeltas(fallback.liveRows, tools, baselines);
      applyCategoryDeltas(fallback.categoryRows, tools, baselines);
      changed = true;
    } else if (fallback.consumed) {
      changed = true;
    }
  }
  return changed;
}

/**
 * Load historical metrics idempotently from SQLite snapshots + live audit_logs,
 * with JSONL fallback when SQLite is unavailable or memory-backed.
 */
export function loadHistorical(
  tools: Map<string, ToolMetric>,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  jsonlState: JsonlState,
  systemDb: SystemDb | null,
  lastPercentileUpdate: { value: number },
): void {
  if (!systemDb && getAuditJsonlPath() === undefined) return;

  const isMemoryDb = systemDb?.isMemoryDb ?? false;
  let db: SqliteDbHandle | null = null;
  if (systemDb && !isMemoryDb) {
    try {
      db = systemDb.getDb();
    } catch {
      // db remains null if native bindings fail to initialize
    }
  }

  let parsedLiveRows: LiveMetricRow[] = [];
  let baselines: SnapshotBaselines = createEmptyBaselines();
  let since = "1970-01-01T00:00:00.000Z";
  let watermarks: ReturnType<typeof loadSqliteSnapshotsAndLive>["watermarks"] = null;

  if (db) {
    const sqliteData = loadSqliteSnapshotsAndLive(db, tools);
    parsedLiveRows = sqliteData.parsedLiveRows;
    baselines = sqliteData.baselines;
    since = sqliteData.since;
    watermarks = sqliteData.watermarks;
    if (sqliteData.changed) {
      if (parsedLiveRows.length > 0) {
        applyLiveDeltas(parsedLiveRows, tools, baselines);
      }
      applyCategoryDeltas(sqliteData.parsedLiveCategoryRows, tools, baselines);
    }
  }

  if (parsedLiveRows.length === 0 && (db === null || isMemoryDb)) {
    const fallback = loadJsonlFallback(jsonlState, resources, cache, since);
    if (fallback.liveRows.length > 0 && (fallback.consumed || tools.size === 0)) {
      applyLiveDeltas(fallback.liveRows, tools, baselines);
      applyCategoryDeltas(fallback.categoryRows, tools, baselines);
    }
  }

  if (db) {
    loadSqlitePercentilesAndAssets(
      db,
      tools,
      resources,
      cache,
      lastPercentileUpdate,
      baselines.calls.size,
      parsedLiveRows.length,
      since,
      watermarks,
    );
  }
}
