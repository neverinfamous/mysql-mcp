import type ivm from "isolated-vm";
import { transformAutoReturn } from "./auto-return.js";
import { isRecord } from "../utils/type-guards.js";
import { SANDBOX_SNAPSHOT_CODE } from "./sandbox-ivm-bootstrap.js";

export interface WarmIsolateEnv {
  ivmLib: typeof ivm;
  isolate: ivm.Isolate;
  context: ivm.Context;
  hasSnapshot: boolean;
}

const snapshotCache = new WeakMap<typeof ivm, ivm.ExternalCopy<ArrayBuffer> | null>();

export function getBootstrapSnapshot(ivmLib: typeof ivm): ivm.ExternalCopy<ArrayBuffer> | null {
  if (snapshotCache.has(ivmLib)) {
    return snapshotCache.get(ivmLib) ?? null;
  }
  if (typeof ivmLib.Isolate?.createSnapshot !== "function") {
    snapshotCache.set(ivmLib, null);
    return null;
  }
  try {
    const snap = ivmLib.Isolate.createSnapshot([{ code: SANDBOX_SNAPSHOT_CODE }]);
    snapshotCache.set(ivmLib, snap);
    return snap;
  } catch {
    snapshotCache.set(ivmLib, null);
    return null;
  }
}

/** Dispose an unused pre-warmed isolate environment. */
export function disposeWarmIsolateEnv(env: WarmIsolateEnv): void {
  try {
    env.context.release();
  } catch {
    /* ignore */
  }
  try {
    if (!env.isolate.isDisposed) {
      env.isolate.dispose();
    }
  } catch {
    /* ignore */
  }
}

/** Pre-warm a single-use clean V8 isolate and context off the critical execution path. */
export async function prewarmIsolateEnv(
  ivmLib: typeof ivm,
  memoryLimitMb: number,
): Promise<WarmIsolateEnv | null> {
  let isolate: ivm.Isolate | undefined;
  try {
    const snapshot = getBootstrapSnapshot(ivmLib);
    isolate = new ivmLib.Isolate({
      memoryLimit: memoryLimitMb,
      ...(snapshot !== null ? { snapshot } : {}),
    });
    const context = await isolate.createContext();
    return {
      ivmLib,
      isolate,
      context,
      hasSnapshot: snapshot !== null,
    };
  } catch {
    if (isolate !== undefined && !isolate.isDisposed) {
      try {
        isolate.dispose();
      } catch {
        /* ignore */
      }
    }
    return null;
  }
}

export function releaseIsolateResources(
  refCleanup: ivm.Reference<unknown>[],
  logRef: ivm.Reference<unknown> | undefined,
  script: ivm.Script | undefined,
  jail: ivm.Reference<Record<string, unknown>> | undefined,
  context: ivm.Context | undefined,
  isolate: ivm.Isolate,
): void {
  for (const ref of refCleanup) {
    try {
      ref.release();
    } catch {
      /* ignore */
    }
  }
  const releaseTarget = (handle: { release(): void } | undefined): void => {
    try {
      handle?.release();
    } catch {
      /* ignore */
    }
  };
  releaseTarget(logRef);
  releaseTarget(script);
  releaseTarget(jail);
  releaseTarget(context);
  try {
    isolate.dispose();
  } catch {
    /* ignore */
  }
}

export function buildIsolateWrappedCode(code: string, maxResultSize: number): string {
  return `(async () => {
      "use strict";
      const __finalize = globalThis.__sandbox_finalize;
      const __finalizeError = globalThis.__sandbox_finalize_error;
      const Buffer = globalThis.Buffer;
      const TextEncoder = globalThis.TextEncoder;
      const TextDecoder = globalThis.TextDecoder;
      const atob = globalThis.atob;
      const btoa = globalThis.btoa;
      try {
        const __sandbox_result = await (async () => {
          "use strict";
          ${transformAutoReturn(code)}
        })();
        return __finalize(__sandbox_result, ${String(maxResultSize)});
      } catch (e) {
        return __finalizeError(e);
      }
    })()`;
}

export async function runIsolateScriptWithTimeout(
  script: ivm.Script,
  context: ivm.Context,
  wallTimeoutMs: number,
  cpuTimeoutMs: number,
): Promise<{ __isIsolateSuccess?: boolean; dataJson?: string; data?: unknown; message?: string } | undefined> {
  let timeoutTimer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      reject(new Error("Script execution timed out."));
    }, wallTimeoutMs);
    timeoutTimer.unref?.();
  });

  const scriptPromise = script.run(context, {
    timeout: cpuTimeoutMs,
    promise: true,
    copy: true,
  });
  // [SIDE-EFFECT]: Sink late rejections if wall-clock timeoutPromise wins Promise.race before isolate.dispose().
  scriptPromise.catch(() => undefined);

  try {
    const raw: unknown = await Promise.race([scriptPromise, timeoutPromise]);
    if (!isRecord(raw)) return undefined;
    const success = raw["__isIsolateSuccess"];
    const message = raw["message"];
    const dataJson = raw["dataJson"];
    return {
      ...(typeof success === "boolean" ? { __isIsolateSuccess: success } : {}),
      ...(typeof dataJson === "string" ? { dataJson } : {}),
      ...(typeof message === "string" ? { message } : {}),
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

export async function readIsolateMetricsSafely(
  isolate: ivm.Isolate,
): Promise<{ cpuTimeMs: number; memoryUsedMb: number }> {
  try {
    const cpuTimeMs = Math.round(Number(isolate.cpuTime) / 1e6);
    const heapStats = await isolate.getHeapStatistics();
    const memoryUsedMb = Math.round((heapStats.used_heap_size / (1024 * 1024)) * 100) / 100;
    return { cpuTimeMs, memoryUsedMb };
  } catch {
    return { cpuTimeMs: 0, memoryUsedMb: 0 };
  }
}

export interface ParsedIsolateResult {
  value: unknown;
  resultBytes?: number;
}

const MAX_TRUNCATION_ENVELOPE_BYTES = 16_384;

export function parseIsolateResultWithBytes(
  isolateRes: {
    __isIsolateSuccess?: boolean;
    message?: string;
    dataJson?: string;
    data?: unknown;
  } | null | undefined,
  maxResultSize?: number,
): ParsedIsolateResult {
  if (isolateRes?.__isIsolateSuccess === false) {
    throw new Error(isolateRes.message ?? "Unknown isolate error");
  }
  if (isolateRes?.__isIsolateSuccess) {
    if (isolateRes.dataJson !== undefined) {
      const resultBytes = Buffer.byteLength(isolateRes.dataJson, "utf8");
      if (
        maxResultSize !== undefined &&
        resultBytes > Math.max(maxResultSize, MAX_TRUNCATION_ENVELOPE_BYTES)
      ) {
        throw new Error(
          `Sandbox result exceeds byte limit (${String(resultBytes)} > ${String(maxResultSize)})`,
        );
      }
      return {
        value: JSON.parse(isolateRes.dataJson) as unknown,
        resultBytes,
      };
    }
    return { value: undefined };
  }
  throw new Error("Invalid isolate execution response");
}

export function parseIsolateResult(isolateRes: {
  __isIsolateSuccess?: boolean;
  message?: string;
  dataJson?: string;
  data?: unknown;
} | null | undefined): unknown {
  return parseIsolateResultWithBytes(isolateRes).value;
}

function cloneRecordWithKey(
  record: Record<string, unknown>,
  overrideKey: string,
): Record<string, unknown> {
  const revived: Record<string, unknown> = {};
  for (const copyKey in record) {
    if (copyKey !== "__proto__" && copyKey !== overrideKey && Object.hasOwn(record, copyKey)) {
      revived[copyKey] = record[copyKey];
    }
  }
  return revived;
}

const MAX_REVIVE_DEPTH = 32;

const DDL_TOOL_NAMES = new Set([
  "createTable",
  "dropTable",
  "createIndex",
  "enableVersioning",
  "disableVersioning",
  "createTrigger",
  "dropTrigger",
  "createSchema",
  "dropSchema",
  "createView",
  "dropView",
]);

const READ_WRITE_QUERY_LABELS = new Set([
  "readQuery",
  "writeQuery",
  "execute",
  "query",
  "exec",
  "run",
  "executeQuery",
  "executeReadQuery",
  "executeWriteQuery",
]);

export function shouldDelayAfterDdl(
  methodLabel: string,
  args: unknown[],
  parsedResult: unknown,
): boolean {
  if (isRecord(parsedResult) && parsedResult["success"] === false) {
    return false;
  }
  if (DDL_TOOL_NAMES.has(methodLabel)) {
    return true;
  }
  if (!READ_WRITE_QUERY_LABELS.has(methodLabel)) {
    return false;
  }
  const firstArg = args[0];
  let sql = typeof firstArg === "string" ? firstArg : "";
  if (sql === "" && isRecord(firstArg)) {
    const record = firstArg;
    if (typeof record["query"] === "string") sql = record["query"];
    else if (typeof record["sql"] === "string") sql = record["sql"];
    else if (typeof record["statement"] === "string") sql = record["statement"];
  }
  return sql !== "" && /^\s*(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(sql);
}

export function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export function rpcResultReplacer(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Error) return { name: v.name, message: v.message };
  return v;
}

/** Copy-on-write Buffer reviver: returns original reference untouched when no serialized Buffers exist. */
export function reviveBuffers(obj: unknown, depth = 0): unknown {
  if (depth > MAX_REVIVE_DEPTH || obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    let cloned: unknown[] | null = null;
    for (let i = 0; i < obj.length; i++) {
      const item: unknown = obj[i];
      const next = reviveBuffers(item, depth + 1);
      if (next !== item) {
        cloned ??= obj.slice();
        cloned[i] = next;
      }
    }
    return cloned ?? obj;
  }
  if (!isRecord(obj)) return obj;
  const record = obj;
  const bufData = record["data"];
  if (record["type"] === "Buffer" && Array.isArray(bufData)) {
    const buf = Buffer.allocUnsafe(bufData.length);
    let valid = true;
    for (let i = 0; i < bufData.length; i++) {
      const b: unknown = bufData[i];
      if (typeof b !== "number") { valid = false; break; }
      buf[i] = b;
    }
    if (valid) return buf;
  }
  let revived: Record<string, unknown> | null = null;
  for (const k in record) {
    if (k === "__proto__" || !Object.hasOwn(record, k)) continue;
    const orig = record[k];
    const next = reviveBuffers(orig, depth + 1);
    if (next !== orig) {
      revived ??= cloneRecordWithKey(record, k);
      revived[k] = next;
    }
  }
  return revived ?? record;
}
