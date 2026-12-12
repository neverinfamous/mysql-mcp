/** mysql-mcp — Historical Metrics JSONL Entry & Ring-Buffer Helpers */
import * as fs from "fs";
import { classifyErrorMessage } from "../../../utils/error-suggestions.js";
import { isRecord } from "../../../utils/type-guards.js";
import type { JsonlState } from "../types.js";

export function getJsonlReadFlags(): number {
  try {
    return fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  } catch {
    return 0;
  }
}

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

export function ingestJsonlContent(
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
