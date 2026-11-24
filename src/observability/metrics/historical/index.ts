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
  LiveCategoryRow,
  LiveMetricRow,
  SnapshotBaselines,
  SqliteDbHandle,
} from "./sqlite-loader.js";
import { loadJsonlFallback } from "./jsonl-loader.js";
import { applyCategoryDeltas, applyLiveDeltas } from "./delta-merger.js";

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
  if (!systemDb) return;

  let db: SqliteDbHandle | null = null;
  try {
    db = systemDb.getDb();
  } catch {
    // db remains null if native bindings fail to initialize
  }

  let parsedLiveRows: LiveMetricRow[] = [];
  let parsedLiveCategoryRows: LiveCategoryRow[] = [];
  let baselines: SnapshotBaselines = createEmptyBaselines();
  let since = "1970-01-01T00:00:00.000Z";

  if (db) {
    const sqliteData = loadSqliteSnapshotsAndLive(db, tools);
    parsedLiveRows = sqliteData.parsedLiveRows;
    parsedLiveCategoryRows = sqliteData.parsedLiveCategoryRows;
    baselines = sqliteData.baselines;
    since = sqliteData.since;
  }

  const isMemoryDb = systemDb?.isMemoryDb ?? false;
  if (parsedLiveRows.length === 0 && (db === null || isMemoryDb)) {
    const fallback = loadJsonlFallback(jsonlState, resources, cache, since);
    if (fallback.liveRows.length > 0) {
      parsedLiveRows = fallback.liveRows;
      parsedLiveCategoryRows = fallback.categoryRows;
    }
  }

  applyLiveDeltas(parsedLiveRows, tools, baselines);

  if (db !== null || parsedLiveCategoryRows.length > 0) {
    applyCategoryDeltas(parsedLiveCategoryRows, tools, baselines);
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
    );
  }
}
