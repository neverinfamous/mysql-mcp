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
      ...("data" in raw ? { data: raw["data"] } : {}),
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

export function parseIsolateResult(isolateRes: {
  __isIsolateSuccess?: boolean;
  message?: string;
  dataJson?: string;
  data?: unknown;
} | null | undefined): unknown {
  if (isolateRes?.__isIsolateSuccess === false) {
    throw new Error(isolateRes.message ?? "Unknown isolate error");
  }
  if (isolateRes?.__isIsolateSuccess) {
    return isolateRes.dataJson !== undefined
      ? (JSON.parse(isolateRes.dataJson) as unknown)
      : isolateRes.data;
  }
  return isolateRes;
}
