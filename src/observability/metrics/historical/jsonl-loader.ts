/** mysql-mcp — Historical Metrics JSONL Fallback Loader */
import * as fs from "fs";
import { lstat, open } from "node:fs/promises";
function getJsonlReadFlags(): number {
  try { return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0); } catch { return 0; }
}
import { classifyErrorMessage } from "../../../utils/error-suggestions.js";
import { isRecord } from "../../../utils/type-guards.js";
import { logger } from "../../../utils/logger.js";
import { ResourceMetric } from "../models.js";
import type { CacheMetric } from "../models.js";
import type { JsonlState } from "../types.js";
import type { LiveCategoryRow, LiveMetricRow } from "./sqlite-loader.js";
import { scanCliFlag } from "../../../cli/args/cli-options.js";

function processResourceEntry(
  entry: Record<string, unknown>,
  toolName: string,
  jsonlState: JsonlState,
): void {
  if (toolName === "mysql://pool/stats" && entry["args"] !== undefined) {
    const rawArgs = entry["args"];
    const args: Record<string, number> = {};
    if (isRecord(rawArgs)) {
      for (const [k, v] of Object.entries(rawArgs)) {
        if (typeof v === "number") args[k] = v;
      }
    }
    const pid = args["pid"] ?? 0;
    const current = jsonlState.poolStatsByPid.get(pid) ?? {
      total: 0,
      active: 0,
      idle: 0,
      waiting: 0,
      totalQueries: 0,
    };
    jsonlState.poolStatsByPid.set(pid, {
      total: args["total"] ?? current.total,
      active: args["active"] ?? current.active,
      idle: args["idle"] ?? current.idle,
      waiting: args["waiting"] ?? current.waiting,
      totalQueries: Math.max(current.totalQueries, args["totalQueries"] ?? 0),
    });
    return;
  }

  const stat = jsonlState.resourceStats.get(toolName) ?? {
    reads: 0,
    readBytes: 0,
  };
  stat.reads++;
  const rawEntryArgs = entry["args"];
  const entryArgs = isRecord(rawEntryArgs) ? rawEntryArgs : undefined;
  const entryBytes =
    typeof entry["bytes"] === "number"
      ? entry["bytes"]
      : typeof entryArgs?.["bytes"] === "number"
        ? entryArgs["bytes"]
        : 0;
  if (Number.isFinite(entryBytes) && entryBytes > 0) {
    stat.readBytes += entryBytes;
  }
  jsonlState.resourceStats.set(toolName, stat);
}

function recordJsonlErrorStats(
  entry: Record<string, unknown>,
  stats: NonNullable<ReturnType<JsonlState["toolStats"]["get"]>>,
): void {
  stats.errors++;
  const errStr = typeof entry["error"] === "string" ? entry["error"] : "unknown error";
  let eType = typeof entry["errorType"] === "string" ? entry["errorType"] : undefined;
  let eCat = typeof entry["errorCategory"] === "string" ? entry["errorCategory"] : undefined;

  if (!eType || !eCat) {
    const classified = classifyErrorMessage(errStr);
    eType ??= classified.type;
    eCat ??= classified.category;
  }
  const tKey = eType ?? "unknown";
  const cKey = eCat ?? "unknown";
  const prevType = Object.hasOwn(stats.errorTypes, tKey) ? stats.errorTypes[tKey] : undefined;
  Object.defineProperty(stats.errorTypes, tKey, {
    value: (typeof prevType === "number" ? prevType : 0) + 1,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const prevCat = Object.hasOwn(stats.errorCategories, cKey) ? stats.errorCategories[cKey] : undefined;
  Object.defineProperty(stats.errorCategories, cKey, {
    value: (typeof prevCat === "number" ? prevCat : 0) + 1,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

const DURATION_CAP = 10_000;
const durationRingState = new WeakMap<
  number[],
  { cursor: number; dirty: boolean; p50: number; p95: number; p99: number }
>();

export function recordRingDuration(durations: number[], durationMs: number): void {
  let state = durationRingState.get(durations);
  if (!state) {
    state = { cursor: 0, dirty: true, p50: 0, p95: 0, p99: 0 };
    durationRingState.set(durations, state);
  }
  if (durations.length < DURATION_CAP) {
    durations.push(durationMs);
  } else {
    durations[state.cursor] = durationMs;
    state.cursor = (state.cursor + 1) % DURATION_CAP;
  }
  state.dirty = true;
}

export function getCachedRingPercentiles(
  durations: number[],
): { p50: number; p95: number; p99: number } {
  const state = durationRingState.get(durations);
  if (state && !state.dirty) {
    return { p50: state.p50, p95: state.p95, p99: state.p99 };
  }
  const sorted = [...durations].sort((a, b) => a - b);
  const getP = (p: number): number => {
    const idx = Math.floor((sorted.length - 1) * p);
    return sorted[idx] ?? 0;
  };
  const result = { p50: getP(0.5), p95: getP(0.95), p99: getP(0.99) };
  if (state) {
    state.p50 = result.p50;
    state.p95 = result.p95;
    state.p99 = result.p99;
    state.dirty = false;
  } else {
    durationRingState.set(durations, {
      cursor: 0,
      dirty: false,
      ...result,
    });
  }
  return result;
}

function processJsonlEntry(
  entry: Record<string, unknown>,
  jsonlState: JsonlState,
  since: string,
): void {
  const category = typeof entry["category"] === "string" ? entry["category"] : undefined;
  const entryType = typeof entry["type"] === "string" ? entry["type"] : undefined;
  const toolName =
    typeof entry["tool"] === "string"
      ? entry["tool"]
      : typeof entry["name"] === "string"
        ? entry["name"]
        : undefined;

  if ((entryType !== "tool" && toolName === undefined) || toolName === undefined || toolName === "") return;

  const entryTimestamp = typeof entry["timestamp"] === "string" ? entry["timestamp"] : undefined;
  if (entryTimestamp !== undefined && entryTimestamp <= since) return;

  if (category === "resource") {
    processResourceEntry(entry, toolName, jsonlState);
    return;
  }

  const stats = jsonlState.toolStats.get(toolName) ?? {
    calls: 0,
    errors: 0,
    tokens: 0,
    completionTokens: 0,
    durations: [],
    errorTypes: {},
    errorCategories: {},
  };

  if (typeof entry["durationMs"] === "number") recordRingDuration(stats.durations, entry["durationMs"]);
  jsonlState.toolStats.set(toolName, stats);
  stats.calls++;

  if (entry["success"] === false) recordJsonlErrorStats(entry, stats);
  if (typeof entry["tokenEstimate"] === "number") stats.tokens += entry["tokenEstimate"];
  if (typeof entry["completionTokens"] === "number") stats.completionTokens += entry["completionTokens"];
}

function ingestJsonlContent(
  content: string,
  jsonlState: JsonlState,
  since: string,
): void {
  const len = content.length;
  let pos = 0;
  while (pos < len) {
    const nlIdx = content.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? len : nlIdx;
    if (lineEnd > pos) {
      const line = content.slice(pos, lineEnd);
      try {
        const entry: unknown = JSON.parse(line);
        if (isRecord(entry)) {
          processJsonlEntry(entry, jsonlState, since);
        }
      } catch {
        // Ignore malformed individual lines
      }
    }
    pos = nlIdx === -1 ? len : nlIdx + 1;
  }
}

const MAX_JSONL_CHUNK_BYTES = 256 * 1024;
let cachedCliAuditPath: string | null = null;

interface JsonlFallbackSnapshotCache {
  since: string;
  liveRows: LiveMetricRow[];
  categoryRows: LiveCategoryRow[];
  syncedResources: Map<string, ResourceMetric>;
  syncedCache: CacheMetric;
}

const jsonlSnapshotCache = new WeakMap<JsonlState, JsonlFallbackSnapshotCache>();

function skipOversizedLineSync(
  fd: number,
  buffer: Buffer,
  startOffset: number,
  fileSize: number,
): number | null {
  let scanOffset = startOffset;
  while (scanOffset < fileSize) {
    const skipToRead = Math.min(buffer.length, fileSize - scanOffset);
    const skipRead = fs.readSync(fd, buffer, 0, skipToRead, scanOffset);
    if (skipRead <= 0) return null;
    const nlIdx = buffer.subarray(0, skipRead).indexOf(0x0a);
    if (nlIdx !== -1) return scanOffset + nlIdx + 1;
    scanOffset += skipRead;
  }
  return null;
}

function parseJsonlChunked(
  jsonlPath: string,
  jsonlState: JsonlState,
  since: string,
): boolean {
  let fd: number | undefined;
  let consumedAny = false;
  try {
    fd = fs.openSync(jsonlPath, getJsonlReadFlags());
    const stat = fs.fstatSync(fd);
    if (stat.size < jsonlState.offset) jsonlState.offset = 0;
    if (stat.size <= jsonlState.offset) return false;

    const buffer = Buffer.allocUnsafe(Math.min(MAX_JSONL_CHUNK_BYTES, stat.size - jsonlState.offset));
    while (jsonlState.offset < stat.size) {
      const toRead = Math.min(buffer.length, stat.size - jsonlState.offset);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, jsonlState.offset);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        if (bytesRead < buffer.length) break;
        const nextLineOffset = skipOversizedLineSync(fd, buffer, jsonlState.offset + bytesRead, stat.size);
        if (nextLineOffset === null) break;
        jsonlState.offset = nextLineOffset;
        continue;
      }
      jsonlState.offset += lastNewline + 1;
      ingestJsonlContent(slice.subarray(0, lastNewline).toString("utf8"), jsonlState, since);
      consumedAny = true;
    }
    return consumedAny;
  } catch (e: unknown) {
    if (typeof e === "object" && e !== null && "code" in e && e.code !== "ENOENT") {
      throw e;
    }
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Incrementally parse complete newline-terminated lines from the JSONL audit log.
 * Leaves partial trailing lines unconsumed until the next newline arrives.
 */
export function parseJsonlFile(
  jsonlPath: string,
  jsonlState: JsonlState,
  since: string,
): void {
  void parseJsonlChunked(jsonlPath, jsonlState, since);
}

function applyJsonlResourceStats(
  jsonlState: JsonlState,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
): void {
  for (const [uri, stat] of jsonlState.resourceStats.entries()) {
    if (uri === "mysql://cache/hit") {
      cache.hits = Math.max(cache.hits, stat.reads);
      continue;
    }
    if (uri === "mysql://cache/miss") {
      cache.misses = Math.max(cache.misses, stat.reads);
      continue;
    }
    if (uri === "mysql://pool/stats") continue;

    let metric = resources.get(uri);
    if (!metric) {
      metric = new ResourceMetric();
      resources.set(uri, metric);
    }
    metric.reads = Math.max(metric.reads, stat.reads);
    metric.readBytes = Math.max(metric.readBytes, stat.readBytes);
  }
}

function resolveAuditLogCliPath(): string | undefined {
  if (cachedCliAuditPath !== null) {
    return cachedCliAuditPath === "" ? undefined : cachedCliAuditPath;
  }
  const found = scanCliFlag(process.argv.slice(2), "--audit-log").value;
  cachedCliAuditPath = found ?? "";
  return found;
}

function buildSnapshotFromState(
  jsonlState: JsonlState,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  since: string,
  consumed: boolean,
): { liveRows: LiveMetricRow[]; categoryRows: LiveCategoryRow[]; consumed: boolean } {
  const cached = jsonlSnapshotCache.get(jsonlState);
  if (!consumed && cached?.since === since) {
    if (cached.syncedResources !== resources || cached.syncedCache !== cache) {
      applyJsonlResourceStats(jsonlState, resources, cache);
      cached.syncedResources = resources;
      cached.syncedCache = cache;
    }
    return { liveRows: cached.liveRows, categoryRows: cached.categoryRows, consumed: false };
  }

  const liveRows: LiveMetricRow[] = [];
  const categoryRows: LiveCategoryRow[] = [];
  for (const [tool, stats] of jsonlState.toolStats.entries()) {
    liveRows.push({
      tool, live_calls: stats.calls, live_errors: stats.errors,
      live_tokens: stats.tokens, live_completion_tokens: stats.completionTokens,
      durations: stats.durations,
    });
    for (const [type, count] of Object.entries(stats.errorTypes)) {
      categoryRows.push({ tool, cat_errors: count, type });
    }
    for (const [cat, count] of Object.entries(stats.errorCategories)) {
      categoryRows.push({ tool, category: cat, cat_errors: count });
    }
  }
  applyJsonlResourceStats(jsonlState, resources, cache);
  jsonlSnapshotCache.set(jsonlState, {
    since, liveRows, categoryRows, syncedResources: resources, syncedCache: cache,
  });
  return { liveRows, categoryRows, consumed };
}

async function skipOversizedLineAsync(
  handle: Awaited<ReturnType<typeof open>>,
  buffer: Buffer,
  startOffset: number,
  fileSize: number,
): Promise<number | null> {
  let scanOffset = startOffset;
  while (scanOffset < fileSize) {
    // eslint-disable-next-line no-await-in-loop -- sequential file chunk scan at advancing byte offset
    const { bytesRead } = await handle.read(
      buffer, 0, Math.min(buffer.length, fileSize - scanOffset), scanOffset,
    );
    if (bytesRead <= 0) return null;
    const nlIdx = buffer.subarray(0, bytesRead).indexOf(0x0a);
    if (nlIdx !== -1) return scanOffset + nlIdx + 1;
    scanOffset += bytesRead;
  }
  return null;
}

async function parseJsonlChunkedAsync(
  jsonlPath: string,
  jsonlState: JsonlState,
  since: string,
): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let consumedAny = false;
  try {
    const preStat = await lstat(jsonlPath);
    if (preStat.isSymbolicLink() || preStat.size <= jsonlState.offset) { if (!preStat.isSymbolicLink() && preStat.size < jsonlState.offset) jsonlState.offset = 0; return false; }
    handle = await open(jsonlPath, getJsonlReadFlags());
    const fileStat = await handle.stat();
    if (fileStat.size < jsonlState.offset) jsonlState.offset = 0;
    if (fileStat.size <= jsonlState.offset) return false;
    const buffer = Buffer.allocUnsafe(Math.min(MAX_JSONL_CHUNK_BYTES, fileStat.size - jsonlState.offset));
    while (jsonlState.offset < fileStat.size) {
      const toRead = Math.min(buffer.length, fileStat.size - jsonlState.offset);
      // eslint-disable-next-line no-await-in-loop -- sequential file chunk reads advancing jsonlState.offset
      const { bytesRead } = await handle.read(buffer, 0, toRead, jsonlState.offset);
      if (bytesRead <= 0) break;
      const slice = buffer.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline === -1) {
        if (bytesRead < buffer.length) break;
        // eslint-disable-next-line no-await-in-loop -- sequential scan past oversized line
        const nextLineOffset = await skipOversizedLineAsync(handle, buffer, jsonlState.offset + bytesRead, fileStat.size);
        if (nextLineOffset === null) break;
        jsonlState.offset = nextLineOffset;
        continue;
      }
      jsonlState.offset += lastNewline + 1;
      ingestJsonlContent(slice.subarray(0, lastNewline).toString("utf8"), jsonlState, since);
      consumedAny = true;
    }
    return consumedAny;
  } catch (e: unknown) {
    if (typeof e === "object" && e !== null && "code" in e && e.code !== "ENOENT") {
      throw e;
    }
    return false;
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

function logJsonlFallbackError(err: unknown): {
  liveRows: LiveMetricRow[];
  categoryRows: LiveCategoryRow[];
  consumed: boolean;
} {
  const code = isRecord(err) ? err["code"] : undefined;
  if (code !== "ENOENT") {
    logger.warn("Historical JSONL metrics fallback failed", {
      module: "SERVER",
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { liveRows: [], categoryRows: [], consumed: false };
}

export function getAuditJsonlPath(): string | undefined {
  const p = process.env["AUDIT_LOG_PATH"] ?? resolveAuditLogCliPath();
  return p === undefined || p === "" || p.trim().toLowerCase() === "stderr" ? undefined : p;
}

/**
 * Populate live tool/category/resource stats from the JSONL fallback file when SQLite is unavailable or memory-backed.
 */
export async function loadJsonlFallbackAsync(
  jsonlState: JsonlState,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  since: string,
): Promise<{ liveRows: LiveMetricRow[]; categoryRows: LiveCategoryRow[]; consumed: boolean }> {
  try {
    const jsonlPath = getAuditJsonlPath();
    if (jsonlPath === undefined) {
      return { liveRows: [], categoryRows: [], consumed: false };
    }
    const consumed = await parseJsonlChunkedAsync(jsonlPath, jsonlState, since);
    return buildSnapshotFromState(jsonlState, resources, cache, since, consumed);
  } catch (err: unknown) {
    return logJsonlFallbackError(err);
  }
}

export function loadJsonlFallback(
  jsonlState: JsonlState,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  since: string,
): { liveRows: LiveMetricRow[]; categoryRows: LiveCategoryRow[]; consumed: boolean } {
  try {
    const jsonlPath = getAuditJsonlPath();
    if (jsonlPath === undefined) {
      return { liveRows: [], categoryRows: [], consumed: false };
    }
    const consumed = parseJsonlChunked(jsonlPath, jsonlState, since);
    return buildSnapshotFromState(jsonlState, resources, cache, since, consumed);
  } catch (err: unknown) {
    return logJsonlFallbackError(err);
  }
}
