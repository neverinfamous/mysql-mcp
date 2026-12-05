/**
 * mysql-mcp - V8 Isolate Execution Engine (`isolated-vm`)
 *
 * Executes LLM-generated code in a fresh V8 isolate with lexical closure RPC
 * bindings, sanitized bounded console logging, strict mode, and unconditional
 * resource disposal on timeout or completion.
 */

import * as crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type ivm from "isolated-vm";
import { DEFAULT_SECURITY_CONFIG, type SandboxResult } from "./types.js";
import { redactInlineSecrets, sanitizeLogText } from "../utils/log-sanitizer.js";
import { isRecord, isAsyncFn } from "../utils/type-guards.js";
import {
  SANDBOX_ATTACH_AND_BIND_CLOSURE,
  SANDBOX_SETUP_AND_BIND_CLOSURE,
} from "./sandbox-ivm-bootstrap.js";
import {
  buildIsolateWrappedCode,
  getBootstrapSnapshot,
  parseIsolateResult,
  readIsolateMetricsSafely,
  releaseIsolateResources,
  runIsolateScriptWithTimeout,
  type WarmIsolateEnv,
} from "./sandbox-ivm-runner.js";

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

type ManifestItemSpec = string | [string, string];

interface CachedGroupEntry {
  methodSpecs: ManifestItemSpec[];
  methods: Map<string, (...args: unknown[]) => Promise<unknown>>;
}

const HOST_UPPER_RE = /[A-Z]/;
const HOST_SNAKE_CASE_RE = /([a-z0-9])([A-Z])/g;

function toHostSnakeSpec(name: string): ManifestItemSpec {
  if (!HOST_UPPER_RE.test(name)) return name;
  const snake = name.replace(
    HOST_SNAKE_CASE_RE,
    (_, prev: string, ch: string) => `${prev}_${ch.toLowerCase()}`,
  );
  return snake !== name ? [name, snake] : name;
}

const groupEntryCache = new WeakMap<object, CachedGroupEntry>();

function getOrBuildGroupEntry(groupObj: Record<string, unknown>): CachedGroupEntry {
  let cached = groupEntryCache.get(groupObj);
  if (cached) return cached;
  const methods = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const methodSpecs: ManifestItemSpec[] = [];
  for (const [methodName, methodFn] of Object.entries(groupObj)) {
    if (!isAsyncFn(methodFn)) continue;
    methods.set(methodName, methodFn);
    methodSpecs.push(toHostSnakeSpec(methodName));
  }
  cached = { methodSpecs, methods };
  groupEntryCache.set(groupObj, cached);
  return cached;
}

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

interface CachedManifestRecord {
  groupCount: number;
  groupObjects: Map<string, object>;
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>;
  topLevelCount: number;
  manifestJson: string;
}

const manifestJsonCache = new WeakMap<object, CachedManifestRecord>();

function rpcResultReplacer(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Error) return { name: v.name, message: v.message };
  return v;
}

function findCachedGroupManifest(apiBindings: Record<string, unknown>): {
  firstGroupObj: object | null;
  cachedCandidate: CachedManifestRecord | undefined;
} {
  let firstGroupObj: object | null = null;
  let cachedCandidate: CachedManifestRecord | undefined;
  let groupCount = 0;
  let topLevelCount = 0;

  for (const groupName in apiBindings) {
    if (!Object.hasOwn(apiBindings, groupName)) continue;
    const groupValue = apiBindings[groupName];
    if (isRecord(groupValue)) {
      groupCount++;
      if (firstGroupObj === null) {
        firstGroupObj = groupValue;
        cachedCandidate = manifestJsonCache.get(firstGroupObj);
      }
      if (cachedCandidate?.groupObjects.get(groupName) !== groupValue) {
        cachedCandidate = undefined;
      }
    } else if (isAsyncFn(groupValue)) {
      topLevelCount++;
    }
  }

  if (
    cachedCandidate?.groupCount === groupCount &&
    cachedCandidate.topLevelCount === topLevelCount
  ) {
    return { firstGroupObj, cachedCandidate };
  }
  return { firstGroupObj, cachedCandidate: undefined };
}

function collectDispatchManifest(apiBindings: Record<string, unknown>): {
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>;
  manifestJson: string;
} {
  const directCached = manifestJsonCache.get(apiBindings);
  if (directCached !== undefined) {
    return {
      groupDispatch: directCached.groupDispatch,
      manifestJson: directCached.manifestJson,
    };
  }

  const { firstGroupObj, cachedCandidate } = findCachedGroupManifest(apiBindings);
  if (cachedCandidate !== undefined) {
    manifestJsonCache.set(apiBindings, cachedCandidate);
    return {
      groupDispatch: cachedCandidate.groupDispatch,
      manifestJson: cachedCandidate.manifestJson,
    };
  }

  const sysSchemaRef = Object.hasOwn(apiBindings, "sysschema")
    ? apiBindings["sysschema"]
    : undefined;
  const groupDispatch = new Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>();
  const manifestGroups: Record<string, ManifestItemSpec[]> = {};
  const manifestGroupAliases: Record<string, string> = {};
  const manifestTopLevel: ManifestItemSpec[] = [];
  const groupObjects = new Map<string, object>();

  for (const groupName in apiBindings) {
    if (!Object.hasOwn(apiBindings, groupName)) continue;
    const groupValue = apiBindings[groupName];
    if (isRecord(groupValue)) {
      groupObjects.set(groupName, groupValue);
      const entry = getOrBuildGroupEntry(groupValue);
      groupDispatch.set(groupName, entry.methods);
      if (!(groupName === "sys" && groupValue === sysSchemaRef)) {
        manifestGroups[groupName] = entry.methodSpecs;
        const spec = toHostSnakeSpec(groupName);
        if (Array.isArray(spec)) {
          manifestGroupAliases[groupName] = spec[1];
        }
      }
    } else if (isAsyncFn(groupValue)) {
      manifestTopLevel.push(toHostSnakeSpec(groupName));
    }
  }

  const manifestJson = JSON.stringify({
    groups: manifestGroups,
    groupAliases: manifestGroupAliases,
    topLevel: manifestTopLevel,
  });
  const record: CachedManifestRecord = {
    groupCount: groupDispatch.size,
    groupObjects,
    groupDispatch,
    topLevelCount: manifestTopLevel.length,
    manifestJson,
  };
  manifestJsonCache.set(apiBindings, record);
  if (firstGroupObj !== null) {
    manifestJsonCache.set(firstGroupObj, record);
  }
  return {
    groupDispatch,
    manifestJson,
  };
}

async function bindApiToIsolate(
  ivmLib: typeof ivm,
  context: ivm.Context,
  logRef: ivm.Reference<unknown>,
  hasSnapshot: boolean,
  apiBindings: Record<string, unknown>,
  refCleanup: ivm.Reference<unknown>[],
  abortSignal: AbortSignal,
): Promise<void> {
  const { groupDispatch, manifestJson } = collectDispatchManifest(apiBindings);
  const runInCallerContext = AsyncLocalStorage.snapshot();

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
        const rawFn =
          groupName === ""
            ? (Object.hasOwn(apiBindings, methodName) ? apiBindings[methodName] : undefined)
            : groupDispatch.get(groupName)?.get(methodName);
        const fn = isAsyncFn(rawFn) ? rawFn : undefined;
        if (!fn) {
          return JSON.stringify({
            __isHostError: true,
            message: `Unknown API method: ${groupName ? `${groupName}.${methodName}` : methodName}`,
          });
        }
        const rawArgs: unknown = argsJson === "[]" ? [] : JSON.parse(argsJson);
        const parsedArgs: unknown[] = Array.isArray(rawArgs) ? rawArgs : [];
        const revived = argsJson.includes('"Buffer"') ? reviveBuffers(parsedArgs) : parsedArgs;
        const revivedArgs: unknown[] = Array.isArray(revived) ? revived : [];
        const res = await runInCallerContext(() => fn(...revivedArgs));
        let jsonStr: string | undefined;
        if (res instanceof Error) {
          jsonStr = JSON.stringify(res, rpcResultReplacer);
        } else {
          try {
            jsonStr = JSON.stringify(res);
          } catch {
            jsonStr = JSON.stringify(res, rpcResultReplacer);
          }
        }

        if (DEFAULT_DDL_DELAY_MS > 0 && shouldDelayAfterDdl(methodName, parsedArgs, res)) {
          await sleepWithAbort(DEFAULT_DDL_DELAY_MS, abortSignal);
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

  await context.evalClosure(
    hasSnapshot ? SANDBOX_ATTACH_AND_BIND_CLOSURE : SANDBOX_SETUP_AND_BIND_CLOSURE,
    [logRef, dispatchRef, manifestJson],
  );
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
    const rawMsg =
      args.length === 1 && typeof args[0] === "string"
        ? args[0]
        : args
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

export async function executeMysqlIsolate(
  ivmLib: typeof ivm,
  code: string,
  apiBindings: Record<string, unknown>,
  effectiveTimeout: number,
  memoryLimitMb: number,
  maxResultSize: number = DEFAULT_SECURITY_CONFIG.maxResultSize,
  cpuLimitMs?: number,
  warmEnvPromise?: Promise<WarmIsolateEnv | null> | null,
): Promise<SandboxResult & { logs: string[] }> {
  let isolate: ivm.Isolate | undefined;
  let context: ivm.Context | undefined;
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
    const prewarmed = warmEnvPromise ? await warmEnvPromise : null;
    let hasSnapshot: boolean;
    if (prewarmed !== null && !prewarmed.isolate.isDisposed) {
      isolate = prewarmed.isolate;
      context = prewarmed.context;
      hasSnapshot = prewarmed.hasSnapshot;
    } else {
      const snapshot = getBootstrapSnapshot(ivmLib);
      hasSnapshot = snapshot !== null;
      isolate = new ivmLib.Isolate({
        memoryLimit: memoryLimitMb,
        ...(snapshot !== null ? { snapshot } : {}),
      });
      context = await isolate.createContext();
    }
    logRef = createSanitizedLogReference(ivmLib, logs);
    await bindApiToIsolate(ivmLib, context, logRef, hasSnapshot, apiBindings, refCleanup, abortController.signal);
    script = await isolate.compileScript(wrappedSource, { filename: `code-mode-${crypto.randomUUID()}.js` });
    const isolateRes = await runIsolateScriptWithTimeout(script, context, effectiveTimeout, cpuTimeoutMs);
    metricsSnapshot = await readIsolateMetricsSafely(isolate);

    if (hasCpuLimit && metricsSnapshot.cpuTimeMs > cpuLimitMs) {
      throw new Error(`CPU time limit exceeded (${String(metricsSnapshot.cpuTimeMs)}ms > ${String(cpuLimitMs)}ms)`);
    }
    result = parseIsolateResult(isolateRes);
  } catch (error: unknown) {
    success = false;
    errorMsg = redactInlineSecrets(error instanceof Error ? error.message : String(error));
    if (isolate !== undefined && !isolate.isDisposed) {
      metricsSnapshot = await readIsolateMetricsSafely(isolate);
    }
  } finally {
    abortController.abort();
    if (isolate !== undefined) releaseIsolateResources(refCleanup, logRef, script, undefined, context, isolate);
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
