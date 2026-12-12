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
  parseIsolateResultWithBytes,
  readIsolateMetricsSafely,
  releaseIsolateResources,
  reviveBuffers,
  rpcResultReplacer,
  runIsolateScriptWithTimeout,
  shouldDelayAfterDdl,
  sleepWithAbort,
  type WarmIsolateEnv,
} from "./sandbox-ivm-runner.js";

const MAX_RPC_CALLS = 1000;
const MAX_RPC_ARGS_BYTES = 1_048_576;
const MAX_CONCURRENT_RPCS = 16;
const MAX_LOG_ENTRIES = 1000;
const MAX_LOG_LINE_LENGTH = 4096;

const rawDdlDelayMs = (process.env["CODEMODE_DDL_DELAY_MS"] ?? "0").trim();
const parsedDdlDelayMs = /^(?:0|[1-9]\d*)$/.test(rawDdlDelayMs)
  ? Number(rawDdlDelayMs)
  : 0;
const DEFAULT_DDL_DELAY_MS = Number.isSafeInteger(parsedDdlDelayMs)
  ? Math.min(Math.max(0, parsedDdlDelayMs), 10_000)
  : 0;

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
  for (const [methodName, methodFn] of Object.entries(groupObj)) {
    if (isAsyncFn(methodFn)) methods.set(methodName, methodFn);
  }
  const seenAliases = new Set<string>();
  const methodSpecs: ManifestItemSpec[] = [];
  for (const methodName of methods.keys()) {
    const spec = toHostSnakeSpec(methodName);
    if (Array.isArray(spec) && !methods.has(spec[1]) && !seenAliases.has(spec[1])) {
      seenAliases.add(spec[1]);
      methodSpecs.push(spec);
    } else {
      methodSpecs.push(methodName);
    }
  }
  cached = { methodSpecs, methods };
  groupEntryCache.set(groupObj, cached);
  return cached;
}

const manifestJsonCache = new WeakMap<object, CachedManifestRecord>();

interface CachedManifestRecord {
  groupCount: number;
  groupObjects: Map<string, object>;
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>;
  topLevelFns: Map<string, (...args: unknown[]) => Promise<unknown>>;
  manifestJson: string;
}

function findCachedGroupManifest(apiBindings: Record<string, unknown>): {
  firstGroupObj: object | null;
  cachedCandidate: CachedManifestRecord | undefined;
} {
  let firstGroupObj: object | null = null;
  let cachedCandidate: CachedManifestRecord | undefined;
  let groupCount = 0;
  const topLevelEntries: [string, (...args: unknown[]) => Promise<unknown>][] = [];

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
      topLevelEntries.push([groupName, groupValue]);
    }
  }

  if (
    cachedCandidate?.groupCount === groupCount &&
    cachedCandidate.topLevelFns.size === topLevelEntries.length &&
    topLevelEntries.every(([name, fn]) => cachedCandidate.topLevelFns.get(name) === fn)
  ) {
    return { firstGroupObj, cachedCandidate };
  }
  return { firstGroupObj, cachedCandidate: undefined };
}

function resolveUniqueManifestAliases(
  manifestGroups: Record<string, ManifestItemSpec[]>,
  rawTopNames: string[],
  hasSysSchema: boolean,
  usedKeys: Set<string>,
): { manifestGroupAliases: Record<string, string>; hasSysAlias: boolean; manifestTopLevel: ManifestItemSpec[] } {
  const manifestGroupAliases: Record<string, string> = {};
  const manifestTopLevel: ManifestItemSpec[] = [];
  for (const groupName of Object.keys(manifestGroups)) {
    const spec = toHostSnakeSpec(groupName);
    if (Array.isArray(spec) && !usedKeys.has(spec[1])) {
      usedKeys.add(spec[1]);
      manifestGroupAliases[groupName] = spec[1];
    }
  }
  const hasSysAlias = hasSysSchema && !usedKeys.has("sys");
  if (hasSysAlias) usedKeys.add("sys");
  for (const topName of rawTopNames) {
    if (usedKeys.has(topName)) continue;
    usedKeys.add(topName);
    const spec = toHostSnakeSpec(topName);
    if (Array.isArray(spec) && !usedKeys.has(spec[1])) {
      usedKeys.add(spec[1]);
      manifestTopLevel.push(spec);
    } else {
      manifestTopLevel.push(topName);
    }
  }
  return { manifestGroupAliases, hasSysAlias, manifestTopLevel };
}

function collectDispatchManifest(apiBindings: Record<string, unknown>): {
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>;
  manifestJson: string;
} {
  const isFrozenApi = Object.isFrozen(apiBindings);
  const directCached = isFrozenApi ? manifestJsonCache.get(apiBindings) : undefined;
  if (directCached !== undefined) {
    return {
      groupDispatch: directCached.groupDispatch,
      manifestJson: directCached.manifestJson,
    };
  }

  const { firstGroupObj, cachedCandidate } = findCachedGroupManifest(apiBindings);
  if (cachedCandidate !== undefined) {
    if (isFrozenApi) {
      manifestJsonCache.set(apiBindings, cachedCandidate);
    }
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
  const rawTopNames: string[] = [];
  const usedKeys = new Set<string>();
  const groupObjects = new Map<string, object>();
  const topLevelFns = new Map<string, (...args: unknown[]) => Promise<unknown>>();

  for (const groupName in apiBindings) {
    if (!Object.hasOwn(apiBindings, groupName)) continue;
    const groupValue = apiBindings[groupName];
    if (isRecord(groupValue)) {
      groupObjects.set(groupName, groupValue);
      const entry = getOrBuildGroupEntry(groupValue);
      groupDispatch.set(groupName, entry.methods);
      if (!(groupName === "sys" && groupValue === sysSchemaRef)) {
        manifestGroups[groupName] = entry.methodSpecs;
        usedKeys.add(groupName);
      }
    } else if (isAsyncFn(groupValue)) {
      rawTopNames.push(groupName);
      topLevelFns.set(groupName, groupValue);
    }
  }
  const { manifestGroupAliases, hasSysAlias, manifestTopLevel } = resolveUniqueManifestAliases(
    manifestGroups,
    rawTopNames,
    sysSchemaRef !== undefined,
    usedKeys,
  );
  const manifestJson = JSON.stringify({
    groups: manifestGroups,
    groupAliases: manifestGroupAliases,
    hasSysAlias,
    topLevel: manifestTopLevel,
  });
  const record: CachedManifestRecord = {
    groupCount: groupDispatch.size,
    groupObjects,
    groupDispatch,
    topLevelFns,
    manifestJson,
  };
  if (isFrozenApi) {
    manifestJsonCache.set(apiBindings, record);
  }
  if (firstGroupObj !== null && Object.isFrozen(firstGroupObj)) {
    manifestJsonCache.set(firstGroupObj, record);
  }
  return {
    groupDispatch,
    manifestJson,
  };
}

function createDispatchReference(
  ivmLib: typeof ivm,
  apiBindings: Record<string, unknown>,
  groupDispatch: Map<string, Map<string, (...args: unknown[]) => Promise<unknown>>>,
  abortSignal: AbortSignal,
): ivm.Reference<unknown> {
  // [BOUNDARY]: Capture caller AsyncLocalStorage context across the V8 isolate RPC boundary.
  const runInCallerContext = AsyncLocalStorage.snapshot();
  let rpcCount = 0;
  let inFlightRpcs = 0;
  return new ivmLib.Reference(
    async (groupName: string, methodName: string, argsJson: string): Promise<string> => {
      // [INVARIANT]: Fail-closed RPC ingress checks (abortSignal, concurrency, bytes, calls) run before JSON.parse/reviveBuffers, with a second abort latch before host fn.
      if (abortSignal.aborted) {
        return JSON.stringify({ __isHostError: true, message: "Execution aborted" });
      }
      if (inFlightRpcs >= MAX_CONCURRENT_RPCS) {
        return JSON.stringify({ __isHostError: true, message: `RateLimitError: Maximum concurrent RPC calls (${String(MAX_CONCURRENT_RPCS)}) exceeded.` });
      }
      inFlightRpcs++;
      try {
        if (
          argsJson.length > MAX_RPC_ARGS_BYTES ||
          (argsJson.length * 3 > MAX_RPC_ARGS_BYTES &&
            Buffer.byteLength(argsJson, "utf8") > MAX_RPC_ARGS_BYTES)
        ) {
          return JSON.stringify({ __isHostError: true, message: `RPC arguments exceed maximum allowed size (${String(MAX_RPC_ARGS_BYTES)} bytes).` });
        }
        if (++rpcCount > MAX_RPC_CALLS) {
          return JSON.stringify({ __isHostError: true, message: `RateLimitError: QuotaExceededError: Maximum number of host tool calls (${String(MAX_RPC_CALLS)}) exceeded (attempted call ${String(rpcCount)}).` });
        }
        const rawFn = groupName === ""
          ? (Object.hasOwn(apiBindings, methodName) ? apiBindings[methodName] : undefined)
          : groupDispatch.get(groupName)?.get(methodName);
        const fn = isAsyncFn(rawFn) ? rawFn : undefined;
        if (!fn) {
          return JSON.stringify({ __isHostError: true, message: `Unknown API method: ${groupName ? `${groupName}.${methodName}` : methodName}` });
        }
        const rawArgs: unknown = argsJson === "[]" ? [] : JSON.parse(argsJson);
        const parsedArgs: unknown[] = Array.isArray(rawArgs) ? rawArgs : [];
        const revived = argsJson.includes('"Buffer"') ? reviveBuffers(parsedArgs) : parsedArgs;
        const revivedArgs: unknown[] = Array.isArray(revived) ? revived : [];
        if (abortSignal.aborted) {
          return JSON.stringify({ __isHostError: true, message: "Execution aborted" });
        }
        const res = await runInCallerContext(() => fn(...revivedArgs));
        if (abortSignal.aborted) {
          return JSON.stringify({ __isHostError: true, message: "Execution aborted" });
        }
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
      } finally {
        inFlightRpcs--;
      }
    },
  );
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
  const dispatchRef = createDispatchReference(ivmLib, apiBindings, groupDispatch, abortSignal);
  refCleanup.push(dispatchRef);

  await context.evalClosure(
    hasSnapshot ? SANDBOX_ATTACH_AND_BIND_CLOSURE : SANDBOX_SETUP_AND_BIND_CLOSURE,
    [logRef, dispatchRef, manifestJson],
  );
}

const ALLOWED_SANDBOX_LOG_LEVELS = new Set(["LOG", "INFO", "WARN", "ERROR", "DEBUG"]);
const MAX_SANDBOX_LOG_ARGS = 32;

function createSanitizedLogReference(
  ivmLib: typeof ivm,
  logs: string[],
  abortSignal: AbortSignal,
): ivm.Reference<unknown> {
  return new ivmLib.Reference((level: unknown, ...args: unknown[]) => {
    if (abortSignal.aborted) return;
    if (logs.length >= MAX_LOG_ENTRIES) {
      if (logs.length === MAX_LOG_ENTRIES) {
        logs.push("[WARN] Log output limit exceeded; remaining logs truncated");
      }
      return;
    }
    const rawLevel = typeof level === "string" ? level.trim().toUpperCase() : "LOG";
    const safeLevel = ALLOWED_SANDBOX_LOG_LEVELS.has(rawLevel) ? rawLevel : "LOG";
    const boundedArgs = args.slice(0, MAX_SANDBOX_LOG_ARGS);
    const parts: string[] = [];
    let totalLen = 0;
    for (const arg of boundedArgs) {
      let piece: string;
      if (typeof arg === "string") {
        piece = arg;
      } else if (typeof arg === "object" && arg !== null) {
        try {
          piece = JSON.stringify(arg) ?? "[unserializable]";
        } catch {
          piece = "[unserializable]";
        }
      } else {
        piece = String(arg);
      }
      parts.push(piece);
      totalLen += piece.length + 1;
      if (totalLen > MAX_LOG_LINE_LENGTH + 32) break;
    }
    const rawMsg = parts.join(" ");
    const cappedMsg =
      rawMsg.length > MAX_LOG_LINE_LENGTH
        ? `${rawMsg.slice(0, MAX_LOG_LINE_LENGTH)}...[TRUNCATED]`
        : rawMsg;
    const formatted = safeLevel === "LOG" ? cappedMsg : `[${safeLevel}] ${cappedMsg}`;
    const sanitized = sanitizeLogText(formatted);
    logs.push(
      sanitized.length > MAX_LOG_LINE_LENGTH + 32
        ? `${sanitized.slice(0, MAX_LOG_LINE_LENGTH)}...[TRUNCATED]`
        : sanitized,
    );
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
  let resultBytes: number | undefined;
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
    logRef = createSanitizedLogReference(ivmLib, logs, abortController.signal);
    await bindApiToIsolate(ivmLib, context, logRef, hasSnapshot, apiBindings, refCleanup, abortController.signal);
    script = await isolate.compileScript(wrappedSource, { filename: `code-mode-${crypto.randomUUID()}.js` });
    const isolateRes = await runIsolateScriptWithTimeout(script, context, effectiveTimeout, cpuTimeoutMs);
    abortController.abort();
    metricsSnapshot = await readIsolateMetricsSafely(isolate);

    if (hasCpuLimit && metricsSnapshot.cpuTimeMs > cpuLimitMs) {
      throw new Error(`CPU time limit exceeded (${String(metricsSnapshot.cpuTimeMs)}ms > ${String(cpuLimitMs)}ms)`);
    }
    const parsed = parseIsolateResultWithBytes(isolateRes, maxResultSize);
    result = parsed.value;
    resultBytes = parsed.resultBytes;
  } catch (error: unknown) {
    abortController.abort();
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
      ? { result, ...(resultBytes !== undefined ? { resultBytes } : {}) }
      : { error: errorMsg, code: "EXECUTION_ERROR", category: "execution", recoverable: false }),
    logs,
    metrics: {
      wallTimeMs: Math.round(performance.now() - startTime),
      cpuTimeMs: metricsSnapshot.cpuTimeMs,
      memoryUsedMb: metricsSnapshot.memoryUsedMb,
    },
  };
}
