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
  "enableVersioning",
  "disableVersioning",
  "createTrigger",
  "dropTrigger",
  "createIndex",
  "dropIndex",
  "dropTable",
  "renameTable",
  "truncateTable",
]);

function reviveBuffers(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map((item) => reviveBuffers(item));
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
  const revived: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    revived[k] = reviveBuffers(v);
  }
  return revived;
}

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
  if (!["readQuery", "writeQuery", "execute"].includes(methodLabel)) {
    return false;
  }
  const firstArg = args[0];
  let sql = typeof firstArg === "string" ? firstArg : "";
  if (sql === "" && isRecord(firstArg)) {
    const record = firstArg;
    if (typeof record["query"] === "string") sql = record["query"];
    else if (typeof record["sql"] === "string") sql = record["sql"];
  }
  return sql !== "" && /^\s*(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(sql);
}

function buildRpcBindingSnippet(
  targetExpr: string,
  refIdx: number,
  methodLabel: string,
): string {
  return `{
    const ref = $${String(refIdx)};
    ${targetExpr} = (...args) => {
      const safeStr = globalThis.__safe_stringify(args);
      const safeArgs = safeStr === undefined ? [] : JSON.parse(safeStr);
      const promise = ref.apply(undefined, safeArgs, { arguments: { copy: true }, result: { promise: true, copy: true } }).then(res => {
        if (res && typeof res === 'object' && res.__isHostError) throw new Error(res.message);
        return globalThis.wrapResult(globalThis.__revive_sandbox_buffers(res));
      });
      return globalThis.wrapPromise(promise, ${JSON.stringify(methodLabel)});
    };
  }\n`;
}

function createRpcReferenceFactory(
  ivmLib: typeof ivm,
  refCleanup: ivm.Reference<unknown>[],
  closureRefs: ivm.Reference<unknown>[],
): (fn: (...args: unknown[]) => Promise<unknown>, methodLabel: string) => number {
  let rpcCount = 0;
  return (fn: (...args: unknown[]) => Promise<unknown>, methodLabel: string): number => {
    const fnRef = new ivmLib.Reference(async (...args: unknown[]) => {
      try {
        if (++rpcCount > MAX_RPC_CALLS) {
          return {
            __isHostError: true,
            message: `RateLimitError: QuotaExceededError: Maximum number of host tool calls (${String(MAX_RPC_CALLS)}) exceeded (attempted call ${String(rpcCount)}).`,
          };
        }
        const revived = reviveBuffers(args);
        const revivedArgs: unknown[] = Array.isArray(revived) ? revived : [];
        const res = await fn(...revivedArgs);
        const jsonStr = JSON.stringify(res, (_k, v: unknown) => {
          if (typeof v === "bigint") return v.toString();
          if (v instanceof Error) return { name: v.name, message: v.message };
          return v;
        });
        const parsed: unknown = jsonStr === undefined ? undefined : JSON.parse(jsonStr);

        if (shouldDelayAfterDdl(methodLabel, args, parsed)) {
          await new Promise((resolve) => setTimeout(resolve, 1200));
        }
        return parsed;
      } catch (e: unknown) {
        return {
          __isHostError: true,
          message: e instanceof Error ? e.message : String(e),
        };
      }
    });
    refCleanup.push(fnRef);
    const idx = closureRefs.length;
    closureRefs.push(fnRef);
    return idx;
  };
}

function bindApiToIsolate(
  ivmLib: typeof ivm,
  context: ivm.Context,
  apiBindings: Record<string, unknown>,
  refCleanup: ivm.Reference<unknown>[],
): void {
  const closureRefs: ivm.Reference<unknown>[] = [];
  const makeRpcRef = createRpcReferenceFactory(ivmLib, refCleanup, closureRefs);
  let batchedClosureBody = "";

  for (const [groupName, groupValue] of Object.entries(apiBindings)) {
    if (isRecord(groupValue)) {
      batchedClosureBody += `globalThis.mysql[${JSON.stringify(groupName)}] = {};\n`;
      for (const [methodName, methodFn] of Object.entries(groupValue)) {
        if (!isAsyncFn(methodFn)) continue;
        const idx = makeRpcRef(methodFn, methodName);
        batchedClosureBody += buildRpcBindingSnippet(
          `globalThis.mysql[${JSON.stringify(groupName)}][${JSON.stringify(methodName)}]`,
          idx,
          methodName,
        );
      }
    } else if (isAsyncFn(groupValue)) {
      const idx = makeRpcRef(groupValue, groupName);
      batchedClosureBody += buildRpcBindingSnippet(
        `globalThis.mysql[${JSON.stringify(groupName)}]`,
        idx,
        groupName,
      );
    }
  }

  batchedClosureBody += `globalThis.__finalizeMysqlSurface();\n`;
  context.evalClosureSync(batchedClosureBody, closureRefs);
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
        const __sandbox_str = globalThis.__safe_stringify(__sandbox_result);
        if (__sandbox_str === undefined) {
          return { __isIsolateSuccess: true, data: undefined };
        }
        const __maxSize = ${String(maxResultSize)};
        if (__sandbox_str.length > __maxSize || __sandbox_str.length * 3 > __maxSize) {
          const __byteSize = globalThis.__utf8_byte_length(__sandbox_str);
          if (__byteSize > __maxSize) {
            return {
              __isIsolateSuccess: true,
              data: {
                _truncated: true,
                _originalSize: __byteSize,
                _maxSize: __maxSize,
                preview: __sandbox_str.substring(0, 1000) + "...",
              },
            };
          }
        }
        return { __isIsolateSuccess: true, data: JSON.parse(__sandbox_str) };
      } catch (e) {
        const __errMsg = e && e.message ? String(e.message) : String(e);
        return {
          __isIsolateSuccess: false,
          message: __errMsg.length > 16384 ? __errMsg.slice(0, 16384) + "...[TRUNCATED]" : __errMsg,
        };
      }
    })()`;
}

async function runIsolateScriptWithTimeout(
  script: ivm.Script,
  context: ivm.Context,
  effectiveTimeout: number,
): Promise<{ __isIsolateSuccess?: boolean; data?: unknown; message?: string } | undefined> {
  let timeoutTimer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutTimer = setTimeout(() => {
      reject(new Error("Script execution timed out."));
    }, effectiveTimeout);
  });

  const scriptPromise = script.run(context, {
    timeout: effectiveTimeout,
    promise: true,
    copy: true,
  });
  scriptPromise.catch(() => undefined);

  try {
    const raw: unknown = await Promise.race([scriptPromise, timeoutPromise]);
    if (!isRecord(raw)) return undefined;
    const success = raw["__isIsolateSuccess"];
    const message = raw["message"];
    return {
      ...(typeof success === "boolean" ? { __isIsolateSuccess: success } : {}),
      ...("data" in raw ? { data: raw["data"] } : {}),
      ...(typeof message === "string" ? { message } : {}),
    };
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
  }
}

export async function executeMysqlIsolate(
  ivmLib: typeof ivm,
  code: string,
  apiBindings: Record<string, unknown>,
  effectiveTimeout: number,
  memoryLimitMb: number,
  maxResultSize: number = DEFAULT_SECURITY_CONFIG.maxResultSize,
): Promise<SandboxResult & { logs: string[] }> {
  const isolate = new ivmLib.Isolate({ memoryLimit: memoryLimitMb });
  let context: ivm.Context | undefined;
  let jail: ivm.Reference<Record<string, unknown>> | undefined;
  let logRef: ivm.Reference<unknown> | undefined;
  let script: ivm.Script | undefined;
  const refCleanup: ivm.Reference<unknown>[] = [];
  const logs: string[] = [];

  const startTime = performance.now();
  let result: unknown;
  let success = true;
  let errorMsg: string | undefined;

  try {
    context = isolate.createContextSync();
    jail = context.global;
    jail.setSync("global", jail.derefInto());

    logRef = createSanitizedLogReference(ivmLib, logs);
    context.evalClosureSync(SANDBOX_SETUP_CLOSURE, [logRef]);
    bindApiToIsolate(ivmLib, context, apiBindings, refCleanup);

    script = isolate.compileScriptSync(buildIsolateWrappedCode(code, maxResultSize), {
      filename: `code-mode-${crypto.randomUUID()}.js`,
    });
    const isolateRes = await runIsolateScriptWithTimeout(script, context, effectiveTimeout);

    if (isolateRes?.__isIsolateSuccess === false) {
      throw new Error(isolateRes.message ?? "Unknown isolate error");
    }
    result = isolateRes?.__isIsolateSuccess ? isolateRes.data : isolateRes;
  } catch (error: unknown) {
    success = false;
    const rawError = error instanceof Error ? error.message : String(error);
    errorMsg = redactInlineSecrets(rawError);
  } finally {
    releaseIsolateResources(refCleanup, logRef, script, jail, context, isolate);
  }

  const endTime = performance.now();
  return {
    success,
    ...(success
      ? { result }
      : {
          error: errorMsg,
          code: "EXECUTION_ERROR",
          category: "execution",
          recoverable: false,
        }),
    logs,
    metrics: {
      wallTimeMs: Math.round(endTime - startTime),
      cpuTimeMs: Math.round(endTime - startTime),
      memoryUsedMb: 0,
    },
  };
}
