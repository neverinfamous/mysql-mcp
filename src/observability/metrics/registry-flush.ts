import type { Statement, Transaction } from "better-sqlite3";
import type { SystemDb } from "../system-db.js";
import type { ToolMetric, ResourceMetric, CacheMetric } from "./models.js";
import { acknowledgeLocalSnapshotWrite } from "./historical/sqlite-loader.js";

export type SnapshotDbHandle = ReturnType<SystemDb["getDb"]>;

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

export interface SnapshotFlushContext {
  systemDb: SystemDb;
  timestamp: string;
  tools: Map<string, ToolMetric>;
  resources: Map<string, ResourceMetric>;
  cache: CacheMetric;
  lastFlushedToolVersion: Map<string, number>;
  lastFlushedResourceVersion: Map<string, number>;
  lastFlushedCacheVersion: number;
}

/**
 * [INVARIANT] Stage version updates inside `.immediate()` and commit them to
 * in-memory watermarks only after the SQLite transaction succeeds so transient
 * `SQLITE_BUSY` failures are retried on the next flush.
 */
export function writeMetricSnapshots(ctx: SnapshotFlushContext): number {
  const db = ctx.systemDb.getDb();
  const { toolStmt, cacheStmt, resourceStmt } = getSnapshotStatements(db);

  const stagedTools: [string, number][] = [];
  const stagedResources: [string, number][] = [];
  let stagedCacheVersion = ctx.lastFlushedCacheVersion;

  const tx: Transaction<() => void> = db.transaction(() => {
    let maxSnapshotId = 0;
    let maxCacheId = 0;
    let maxResourceId = 0;

    for (const [name, metric] of ctx.tools.entries()) {
      if (ctx.lastFlushedToolVersion.get(name) === metric.version) continue;
      const summary = metric.getSummary();
      const totalErrors = Object.values(summary.errors).reduce((sum, val) => sum + val, 0);
      stagedTools.push([name, metric.version]);
      if (summary.calls === 0 && totalErrors === 0) continue;

      maxSnapshotId = maxRowId(maxSnapshotId, toolStmt.run(
        ctx.timestamp, name, summary.calls, totalErrors,
        summary.p50, summary.p95, summary.p99,
        summary.tokens, summary.completionTokens,
        JSON.stringify(metric.errorCategories), JSON.stringify(metric.errors),
      ));
    }

    if (ctx.lastFlushedCacheVersion !== ctx.cache.version) {
      stagedCacheVersion = ctx.cache.version;
      const cacheSummary = ctx.cache.getSummary();
      if (cacheSummary.hits > 0 || cacheSummary.misses > 0) {
        maxCacheId = maxRowId(maxCacheId, cacheStmt.run(ctx.timestamp, cacheSummary.hits, cacheSummary.misses));
      }
    }

    for (const [uri, metric] of ctx.resources.entries()) {
      if (ctx.lastFlushedResourceVersion.get(uri) === metric.version) continue;
      const summary = metric.getSummary();
      stagedResources.push([uri, metric.version]);
      if (summary.reads === 0 && summary.readBytes === 0) continue;

      maxResourceId = maxRowId(maxResourceId, resourceStmt.run(ctx.timestamp, uri, summary.reads, summary.readBytes));
    }

    if (maxSnapshotId > 0 || maxCacheId > 0 || maxResourceId > 0) {
      acknowledgeLocalSnapshotWrite(db, ctx.tools, maxSnapshotId, ctx.resources, maxCacheId, maxResourceId);
    }
  });

  if (typeof tx.immediate === "function") {
    tx.immediate();
  } else {
    tx();
  }

  for (const [name, ver] of stagedTools) {
    ctx.lastFlushedToolVersion.set(name, ver);
  }
  for (const [uri, ver] of stagedResources) {
    ctx.lastFlushedResourceVersion.set(uri, ver);
  }
  return stagedCacheVersion;
}
