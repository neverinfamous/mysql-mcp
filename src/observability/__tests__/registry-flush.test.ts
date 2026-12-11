import { beforeEach, describe, expect, it, vi } from "vitest";
import { CacheMetric, ResourceMetric, ToolMetric } from "../metrics/models.js";
import type { SystemDb } from "../system-db.js";
import { writeMetricSnapshots, type SnapshotFlushContext } from "../metrics/registry-flush.js";

const mockAcknowledgeLocalSnapshotWrite = vi.fn();

vi.mock("../metrics/historical/sqlite-loader.js", () => ({
  acknowledgeLocalSnapshotWrite: (...args: unknown[]) =>
    mockAcknowledgeLocalSnapshotWrite(...args),
}));

function createFlushFixtures(shouldThrowOnCommit: boolean): {
  ctx: SnapshotFlushContext;
  dbHandle: ReturnType<SystemDb["getDb"]>;
} {
  const toolRun = vi.fn().mockReturnValue({ lastInsertRowid: 42 });
  const cacheRun = vi.fn().mockReturnValue({ lastInsertRowid: 7 });
  const resourceRun = vi.fn().mockReturnValue({ lastInsertRowid: 11 });

  const prepare = vi.fn((sql: string) => {
    if (sql.includes("INTO metrics_snapshots")) return { run: toolRun };
    if (sql.includes("INTO cache_metrics_snapshots")) return { run: cacheRun };
    if (sql.includes("INTO resource_metrics_snapshots")) return { run: resourceRun };
    return { run: vi.fn() };
  });

  const transaction = vi.fn((fn: () => void) => {
    const runner = () => {
      fn();
    };
    runner.immediate = () => {
      fn();
      if (shouldThrowOnCommit) {
        throw new Error("SQLITE_BUSY");
      }
    };
    return runner;
  });

  const dbHandle = { prepare, transaction } as unknown as ReturnType<SystemDb["getDb"]>;
  const systemDb = { getDb: () => dbHandle } as unknown as SystemDb;

  const toolMetric = new ToolMetric();
  toolMetric.record(12, true);

  const resourceMetric = new ResourceMetric();
  resourceMetric.record(256);

  const cacheMetric = new CacheMetric();
  cacheMetric.recordHit();

  const ctx: SnapshotFlushContext = {
    systemDb,
    timestamp: "2026-12-11T19:00:00.000Z",
    tools: new Map([["mysql_read_query", toolMetric]]),
    resources: new Map([["mysql://tables", resourceMetric]]),
    cache: cacheMetric,
    lastFlushedToolVersion: new Map(),
    lastFlushedResourceVersion: new Map(),
    lastFlushedCacheVersion: 0,
  };

  return { ctx, dbHandle };
}

describe("writeMetricSnapshots", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("does not acknowledge watermarks or advance versions when tx.immediate() fails on commit", () => {
    const { ctx } = createFlushFixtures(true);

    expect(() => writeMetricSnapshots(ctx)).toThrow("SQLITE_BUSY");
    expect(mockAcknowledgeLocalSnapshotWrite).not.toHaveBeenCalled();
    expect(ctx.lastFlushedToolVersion.size).toBe(0);
    expect(ctx.lastFlushedResourceVersion.size).toBe(0);
  });

  it("acknowledges watermarks and advances versions only after tx.immediate() succeeds", () => {
    const { ctx, dbHandle } = createFlushFixtures(false);

    const nextCacheVersion = writeMetricSnapshots(ctx);

    expect(mockAcknowledgeLocalSnapshotWrite).toHaveBeenCalledTimes(1);
    expect(mockAcknowledgeLocalSnapshotWrite).toHaveBeenCalledWith(
      dbHandle,
      ctx.tools,
      42,
      ctx.resources,
      7,
      11,
    );
    expect(ctx.lastFlushedToolVersion.get("mysql_read_query")).toBe(1);
    expect(ctx.lastFlushedResourceVersion.get("mysql://tables")).toBe(1);
    expect(nextCacheVersion).toBe(1);
  });
});
