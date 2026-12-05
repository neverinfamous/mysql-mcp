/**
 * mysql-mcp - V8 Isolate Execution Engine (`isolated-vm`)
 *
 * Executes LLM-generated code in a fresh V8 isolate with lexical closure RPC
 * bindings, sanitized bounded console logging, strict mode, and unconditional
 * resource disposal on timeout or completion.
 */

import * as crypto from "node:crypto";
import type ivm from "isolated-vm";
import { DEFAULT_SECURITY_CONFIG, type SandboxResult } from "./types.js";
import { transformAutoReturn } from "./auto-return.js";
import { redactInlineSecrets, sanitizeLogText } from "../utils/log-sanitizer.js";
import { isRecord, isAsyncFn } from "../utils/type-guards.js";
import { SANDBOX_SETUP_CLOSURE } from "./sandbox-ivm-bootstrap.js";

const MAX_RPC_CALLS = 1000;
const MAX_LOG_ENTRIES = 1000;
const MAX_LOG_LINE_LENGTH = 4096;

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

const parsedDdlDelayMs = Number.parseInt(
  process.env["CODEMODE_DDL_DELAY_MS"] ?? "0",
  10,
);
const DEFAULT_DDL_DELAY_MS = Number.isFinite(parsedDdlDelayMs)
  ? Math.min(Math.max(0, parsedDdlDelayMs), 10_000)
  : 0;

/** Copy-on-write Buffer reviver: returns original reference untouched when no serialized Buffers exist. */
function reviveBuffers(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) {
    let cloned: unknown[] | null = null;
    for (let i = 0; i < obj.length; i++) {
      const item: unknown = obj[i];
      const next = reviveBuffers(item);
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
  if (
    record["type"] === "Buffer" &&
    Array.isArray(bufData) &&
    bufData.every((b): b is number => typeof b === "number")
  ) {
    return Buffer.from(bufData);
  }
function defineOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneRecordWithKey(
  record: Record<string, unknown>,
  overrideKey: string,
): Record<string, unknown> {
  const revived: Record<string, unknown> = {};
  for (const copyKey in record) {
    if (copyKey !== "__proto__" && copyKey !== overrideKey && Object.hasOwn(record, copyKey)) {
      defineOwnProp(revived, copyKey, record[copyKey]);
    }
  }
  return revived;
}

  let revived: Record<string, unknown> | null = null;
  for (const k in record) {
    if (k === "__proto__" || !Object.hasOwn(record, k)) continue;
    const orig = record[k];
    const next = reviveBuffers(orig);
    if (next !== orig) {
      revived ??= cloneRecordWithKey(record, k);
      defineOwnProp(revived, k, next);
    }
  }
  return revived ?? record;
}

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

function shouldDelayAfterDdl(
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

const BIND_MANIFEST_CLOSURE = `
  "use strict";
  const dispatchRef = $0;
  const manifest = JSON.parse($1);
  const makeMethod = (groupName, methodName) => (...args) => {
    const safeStr = globalThis.__safe_stringify(args);
    const argsJson = safeStr === undefined ? "[]" : safeStr;
    const promise = dispatchRef.apply(undefined, [groupName, methodName, argsJson], { arguments: { copy: true }, result: { promise: true, copy: true } }).then(resJson => {
      if (resJson === "") return undefined;
      const res = JSON.parse(resJson);
      if (res && typeof res === 'object' && res.__isHostError) throw new Error(res.message);
      return globalThis.wrapResult(globalThis.__revive_sandbox_buffers(res));
    });
    return globalThis.wrapPromise(promise, methodName);
  };
  for (const groupName of Object.keys(manifest.groups)) {
    const methods = manifest.groups[groupName];
    const targetGroup = {};
    for (let i = 0; i < methods.length; i++) {
      const m = methods[i];
      targetGroup[m] = makeMethod(groupName, m);
    }
    globalThis.mysql[groupName] = targetGroup;
  }
  for (let i = 0; i < manifest.topLevel.length; i++) {
    const m = manifest.topLevel[i];
    globalThis.mysql[m] = makeMethod("", m);
  }
  globalThis.__finalizeMysqlSurface();
`;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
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

function collectDispatchManifest(apiBindings: Record<string, unknown>): {
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>;
  topLevelDispatch: Map<string, (...args: unknown[]) => Promise<unknown>>;
  manifestJson: string;
} {
  const groupDispatch = new Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>();
  const topLevelDispatch = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const manifestGroups: Record<string, string[]> = {};
  const manifestTopLevel: string[] = [];

  for (const [groupName, groupValue] of Object.entries(apiBindings)) {
    if (isRecord(groupValue)) {
      const methodMap = new Map<string, (...args: unknown[]) => Promise<unknown>>();
      const methodNames: string[] = [];
      for (const [methodName, methodFn] of Object.entries(groupValue)) {
        if (!isAsyncFn(methodFn)) continue;
        methodMap.set(methodName, methodFn);
        methodNames.push(methodName);
      }
      groupDispatch.set(groupName, methodMap);
      manifestGroups[groupName] = methodNames;
    } else if (isAsyncFn(groupValue)) {
      topLevelDispatch.set(groupName, groupValue);
      manifestTopLevel.push(groupName);
    }
  }
  return {
    groupDispatch,
    topLevelDispatch,
    manifestJson: JSON.stringify({ groups: manifestGroups, topLevel: manifestTopLevel }),
  };
}

function bindApiToIsolate(
  ivmLib: typeof ivm,
  context: ivm.Context,
  apiBindings: Record<string, unknown>,
  refCleanup: ivm.Reference<unknown>[],
  abortSignal: AbortSignal,
): void {
  const { groupDispatch, topLevelDispatch, manifestJson } = collectDispatchManifest(apiBindings);

  let rpcCount = 0;
  const dispatchRef = new ivmLib.Reference(
    async (groupName: string, methodName: string, argsJson: string): Promise<string> => {
      try {
        if (++rpcCount > MAX_RPC_CALLS) {
          return JSON.stringify({
            __isHostError: true,
            message: `RateLimitError: QuotaExceededError: Maximum number of host tool calls (${String(MAX_RPC_CALLS)}) exceeded (attempted call ${String(rpcCount)}).`,
          });
        }
        const fn =
          groupName === ""
            ? topLevelDispatch.get(methodName)
            : groupDispatch.get(groupName)?.get(methodName);
        if (!fn) {
          return JSON.stringify({
            __isHostError: true,
            message: `Unknown API method: ${groupName ? `${groupName}.${methodName}` : methodName}`,
          });
        }
        const rawArgs: unknown = argsJson === "[]" ? [] : JSON.parse(argsJson);
        const parsedArgs: unknown[] = Array.isArray(rawArgs) ? rawArgs : [];
        const revived = reviveBuffers(parsedArgs);
        const revivedArgs: unknown[] = Array.isArray(revived) ? revived : [];
        const res = await fn(...revivedArgs);
        const jsonStr = JSON.stringify(res, (_k, v: unknown) => {
          if (typeof v === "bigint") return v.toString();
          if (v instanceof Error) return { name: v.name, message: v.message };
          return v;
        });

        if (DEFAULT_DDL_DELAY_MS > 0) {
          const parsedForDelay: unknown =
            jsonStr === undefined ? undefined : JSON.parse(jsonStr);
          if (shouldDelayAfterDdl(methodName, parsedArgs, parsedForDelay)) {
            await sleepWithAbort(DEFAULT_DDL_DELAY_MS, abortSignal);
          }
        }
        return jsonStr ?? "";
      } catch (e: unknown) {
        return JSON.stringify({
          __isHostError: true,
          message: redactInlineSecrets(e instanceof Error ? e.message : String(e)),
        });
      }
    },
  );
  refCleanup.push(dispatchRef);

  context.evalClosureSync(BIND_MANIFEST_CLOSURE, [dispatchRef, manifestJson]);
}

function createSanitizedLogReference(
  ivmLib: typeof ivm,
  logs: string[],
): ivm.Reference<unknown> {
  return new ivmLib.Reference((level: string, ...args: unknown[]) => {
    if (logs.length >= MAX_LOG_ENTRIES) {
      if (logs.length === MAX_LOG_ENTRIES) {
        logs.push("[WARN] Log output limit exceeded; remaining logs truncated");
      }
      return;
    }
    const rawMsg = args
      .map((a) =>
        typeof a === "object" && a !== null ? JSON.stringify(a) : String(a),
      )
      .join(" ");
    const safeMsg = sanitizeLogText(
      rawMsg.length > MAX_LOG_LINE_LENGTH
        ? `${rawMsg.slice(0, MAX_LOG_LINE_LENGTH)}...[TRUNCATED]`
        : rawMsg,
    );
    logs.push(level === "LOG" ? safeMsg : `[${level}] ${safeMsg}`);
  });
}

function releaseIsolateResources(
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

function buildIsolateWrappedCode(code: string, maxResultSize: number): string {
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

async function runIsolateScriptWithTimeout(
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

function readIsolateMetricsSafely(isolate: ivm.Isolate): { cpuTimeMs: number; memoryUsedMb: number } {
  try {
    const cpuTimeMs = Math.round(Number(isolate.cpuTime) / 1e6);
    const heapStats = isolate.getHeapStatisticsSync();
    const memoryUsedMb = Math.round((heapStats.used_heap_size / (1024 * 1024)) * 100) / 100;
    return { cpuTimeMs, memoryUsedMb };
  } catch {
    return { cpuTimeMs: 0, memoryUsedMb: 0 };
  }
}

export async function executeMysqlIsolate(
  ivmLib: typeof ivm,
  code: string,
  apiBindings: Record<string, unknown>,
  effectiveTimeout: number,
  memoryLimitMb: number,
  maxResultSize: number = DEFAULT_SECURITY_CONFIG.maxResultSize,
  cpuLimitMs?: number,
): Promise<SandboxResult & { logs: string[] }> {
  let isolate: ivm.Isolate | undefined;
  let context: ivm.Context | undefined;
  let jail: ivm.Reference<Record<string, unknown>> | undefined;
  let logRef: ivm.Reference<unknown> | undefined;
  let script: ivm.Script | undefined;
  const refCleanup: ivm.Reference<unknown>[] = [];
  const logs: string[] = [];
  const abortController = new AbortController();

  const startTime = performance.now();
  let result: unknown;
  let success = true;
  let errorMsg: string | undefined;
  let metricsSnapshot = { cpuTimeMs: 0, memoryUsedMb: 0 };

  const hasCpuLimit = cpuLimitMs !== undefined && Number.isFinite(cpuLimitMs) && cpuLimitMs > 0;
  const cpuTimeoutMs = hasCpuLimit ? Math.min(effectiveTimeout, cpuLimitMs) : effectiveTimeout;
  const wrappedSource = buildIsolateWrappedCode(code, maxResultSize);

  try {
    isolate = new ivmLib.Isolate({ memoryLimit: memoryLimitMb });
    context = isolate.createContextSync();
    jail = context.global;
    logRef = createSanitizedLogReference(ivmLib, logs);
    context.evalClosureSync(SANDBOX_SETUP_CLOSURE, [logRef]);
    bindApiToIsolate(ivmLib, context, apiBindings, refCleanup, abortController.signal);
    script = isolate.compileScriptSync(wrappedSource, {
      filename: `code-mode-${crypto.randomUUID()}.js`,
    });
    const isolateRes = await runIsolateScriptWithTimeout(script, context, effectiveTimeout, cpuTimeoutMs);
    metricsSnapshot = readIsolateMetricsSafely(isolate);

    if (hasCpuLimit && metricsSnapshot.cpuTimeMs > cpuLimitMs) {
      throw new Error(`CPU time limit exceeded (${String(metricsSnapshot.cpuTimeMs)}ms > ${String(cpuLimitMs)}ms)`);
    }
    if (isolateRes?.__isIsolateSuccess === false) {
      throw new Error(isolateRes.message ?? "Unknown isolate error");
    }
    result = isolateRes?.__isIsolateSuccess
      ? isolateRes.dataJson !== undefined
        ? (JSON.parse(isolateRes.dataJson) as unknown)
        : isolateRes.data
      : isolateRes;
  } catch (error: unknown) {
    success = false;
    errorMsg = redactInlineSecrets(error instanceof Error ? error.message : String(error));
    if (isolate !== undefined && !isolate.isDisposed) {
      metricsSnapshot = readIsolateMetricsSafely(isolate);
    }
  } finally {
    abortController.abort();
    if (isolate !== undefined) {
      releaseIsolateResources(refCleanup, logRef, script, jail, context, isolate);
    }
  }

  return {
    success,
    ...(success
      ? { result }
      : { error: errorMsg, code: "EXECUTION_ERROR", category: "execution", recoverable: false }),
    logs,
    metrics: {
      wallTimeMs: Math.round(performance.now() - startTime),
      cpuTimeMs: metricsSnapshot.cpuTimeMs,
      memoryUsedMb: metricsSnapshot.memoryUsedMb,
    },
  };
}
