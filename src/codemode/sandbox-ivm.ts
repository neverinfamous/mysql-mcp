/**
 * mysql-mcp - V8 Isolate Execution Engine (`isolated-vm`)
 *
 * Injects `logRef` and `fnRef_*` via private lexical closures (`context.evalClosureSync`)
 * so zero `ivm.Reference` handles exist on `globalThis`, nullifies `Proxy` after
 * bootstrap, and eliminates host `process.exit` DoS vectors.
 */

import * as crypto from "node:crypto";
import type ivm from "isolated-vm";
import type { SandboxResult } from "./types.js";
import { transformAutoReturn } from "./auto-return.js";

const SANDBOX_SETUP_CLOSURE = `
  const logRef = $0;
  globalThis.Buffer = class Buffer extends Uint8Array {
    static from(data, encoding) {
      if (typeof data === 'string') {
        if (encoding === 'hex') {
          const arr = new Uint8Array(data.length / 2);
          for (let i = 0; i < data.length; i += 2) {
            arr[i / 2] = parseInt(data.substring(i, i + 2), 16);
          }
          return new Buffer(arr);
        } else if (encoding === 'base64') {
          const raw = atob(data);
          const arr = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) {
            arr[i] = raw.charCodeAt(i);
          }
          return new Buffer(arr);
        }
        const encoder = new globalThis.TextEncoder();
        return new Buffer(encoder.encode(data));
      }
      if (Array.isArray(data) || data instanceof Uint8Array || data instanceof ArrayBuffer) {
        return new Buffer(data);
      }
      if (data && data.type === 'Buffer' && Array.isArray(data.data)) {
        return new Buffer(data.data);
      }
      throw new TypeError('Unsupported Buffer.from arguments in sandbox');
    }
    static isBuffer(obj) {
      return obj instanceof Buffer || (obj && obj.type === 'Buffer');
    }
    toString(encoding) {
      if (encoding === 'hex') {
        return Array.from(this).map(b => b.toString(16).padStart(2, '0')).join('');
      }
      if (encoding === 'base64') {
        return btoa(String.fromCharCode.apply(null, this));
      }
      const decoder = new globalThis.TextDecoder();
      return decoder.decode(this);
    }
  };

  globalThis.TextEncoder = class TextEncoder {
    encode(str) {
      let out = [], p = 0;
      for (let i = 0; i < str.length; i++) {
        let c = str.charCodeAt(i);
        if (c < 128) out[p++] = c;
        else if (c < 2048) { out[p++] = (c >> 6) | 192; out[p++] = (c & 63) | 128; }
        else if (((c & 0xFC00) == 0xD800) && (i + 1) < str.length && ((str.charCodeAt(i + 1) & 0xFC00) == 0xDC00)) {
          c = 0x10000 + ((c & 0x03FF) << 10) + (str.charCodeAt(++i) & 0x03FF);
          out[p++] = (c >> 18) | 240; out[p++] = ((c >> 12) & 63) | 128; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        } else {
          out[p++] = (c >> 12) | 224; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        }
      }
      return new Uint8Array(out);
    }
  };

  globalThis.TextDecoder = class TextDecoder {
    decode(arr) {
      let str = "";
      for (let i = 0; i < arr.length; i++) {
        let c = arr[i];
        if (c < 128) str += String.fromCharCode(c);
        else if (c > 191 && c < 224) { str += String.fromCharCode(((c & 31) << 6) | (arr[++i] & 63)); }
        else if (c > 223 && c < 240) { str += String.fromCharCode(((c & 15) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63)); }
        else {
          c = (((c & 7) << 18) | ((arr[++i] & 63) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63)) - 0x10000;
          str += String.fromCharCode(0xD800 | (c >> 10), 0xDC00 | (c & 0x3FF));
        }
      }
      return str;
    }
  };

  globalThis.atob = function(str) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
    let output = '';
    for (let block, charCode, idx = 0, map = chars; str.charAt(idx | 0) || (map = '=', idx % 1); output += map.charAt(63 & block >> 8 - idx % 1 * 8)) {
      charCode = str.charCodeAt(idx += 3/4);
      if (charCode > 0xFF) throw new Error("'atob' failed: The string to be decoded is not correctly encoded.");
      block = block << 8 | charCode;
    }
    return output;
  };

  globalThis.btoa = function(str) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
    let output = '';
    for (let block, charCode, idx = 0, map = chars; str.charAt(idx | 0) || (map = '=', idx % 1); output += map.charAt(63 & block >> 8 - idx % 1 * 8)) {
      charCode = str.charCodeAt(idx += 3/4);
      if (charCode > 0xFF) throw new Error("'btoa' failed: The string to be encoded contains characters outside of the Latin1 range.");
      block = block << 8 | charCode;
    }
    return output;
  };

  const sandboxReplacer = function(k, v) {
    if (this[k] instanceof Uint8Array) {
      return { type: 'Buffer', data: Array.from(this[k]) };
    }
    return v;
  };
  globalThis.__sandbox_replacer = sandboxReplacer;

  const reviveSandboxBuffers = function(obj) {
    if (obj === null || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(item => reviveSandboxBuffers(item));
    if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
      return Buffer.from(obj.data);
    }
    const revived = {};
    for (const k in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        revived[k] = reviveSandboxBuffers(obj[k]);
      }
    }
    return revived;
  };
  globalThis.__revive_sandbox_buffers = reviveSandboxBuffers;

  const stringifyArg = (a) => {
    try {
      return typeof a === 'object' && a !== null ? JSON.stringify(a, sandboxReplacer) : String(a);
    } catch {
      return String(a);
    }
  };
  globalThis.console = {
    log: (...args) => logRef.applyIgnored(undefined, ['LOG', ...args.map(stringifyArg)], { arguments: { copy: true } }),
    error: (...args) => logRef.applyIgnored(undefined, ['ERROR', ...args.map(stringifyArg)], { arguments: { copy: true } }),
    warn: (...args) => logRef.applyIgnored(undefined, ['WARN', ...args.map(stringifyArg)], { arguments: { copy: true } }),
    info: (...args) => logRef.applyIgnored(undefined, ['INFO', ...args.map(stringifyArg)], { arguments: { copy: true } }),
    debug: (...args) => logRef.applyIgnored(undefined, ['DEBUG', ...args.map(stringifyArg)], { arguments: { copy: true } })
  };

  const NativeProxy = globalThis.Proxy;
  globalThis.wrapResult = function(result) {
    if (result !== null && result !== undefined && typeof result === 'object') {
      const isFailed = 'success' in result && result.success === false;
      if (isFailed) {
        return new NativeProxy(result, {
          get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === 'string' && !['then', 'catch', 'finally', 'constructor', 'prototype', 'toJSON', 'isError'].includes(prop)) {
              const errVal = target.error;
              const errorMsg = typeof errVal === 'string' ? errVal : 'Unknown error';
              throw new Error("Attempted to access missing property '" + prop + "' on a failed operation. API Error: " + errorMsg);
            }
            return undefined;
          }
        });
      }
      if (!Array.isArray(result)) {
        return new NativeProxy(result, {
          get(target, prop) {
            if (prop in target) return target[prop];
            const searchObj = (target.data && typeof target.data === 'object') ? target.data : target;
            if (typeof prop === 'string' && prop in searchObj) return searchObj[prop];
            if (prop === Symbol.iterator) {
              const arrayKeys = Object.keys(searchObj).filter(k => Array.isArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ['rows', 'columns', 'tables', 'results', 'items', 'entries', 'keys'].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                return function* () { yield* searchObj[targetKey]; };
              }
            }
            if (typeof prop === 'string' && ['map', 'filter', 'reduce', 'forEach', 'find', 'some', 'every', 'flatMap', 'slice', 'length'].includes(prop)) {
              const arrayKeys = Object.keys(searchObj).filter(k => Array.isArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ['rows', 'columns', 'tables', 'results', 'items', 'entries', 'keys'].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                const arr = searchObj[targetKey];
                if (prop === 'length') return arr.length;
                const method = arr[prop];
                if (typeof method === 'function') return (...args) => method.apply(arr, args);
              }
              const keys = Object.keys(searchObj).join(', ') || 'none';
              throw new TypeError("CodeMode Non-Array Proxy Error: Attempted to call Array method '" + prop + "' on an Object. Keys available: " + keys);
            }
            return undefined;
          }
        });
      }
    }
    return result;
  };

  globalThis.wrapPromise = function(promise, methodName) {
    return new NativeProxy(promise, {
      get(target, prop) {
        if (prop === 'then') return target.then.bind(target);
        if (prop === 'catch') return target.catch.bind(target);
        if (prop === 'finally') return target.finally.bind(target);
        if (typeof prop === 'string' && !['constructor', 'toString', 'valueOf', 'toJSON'].includes(prop)) {
          throw new Error("Attempted to access property '" + prop + "' on a Promise object. Did you forget to 'await' the tool call? (e.g. const result = await mysql.group." + methodName + "(...))");
        }
        return Reflect.get(target, prop);
      }
    });
  };

  globalThis.mysql = {};
  globalThis.__finalizeMysqlSurface = function() {
    const proxyHandler = {
      get(target, prop, receiver) {
        if (typeof prop === "string" && !(prop in target)) {
          const camelProp = prop.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
          if (camelProp in target) return Reflect.get(target, camelProp, receiver);
        }
        return Reflect.get(target, prop, receiver);
      }
    };
    globalThis.mysql = new NativeProxy(globalThis.mysql, proxyHandler);
    for (const key of Object.keys(globalThis.mysql)) {
      if (typeof globalThis.mysql[key] === "object" && globalThis.mysql[key] !== null) {
        globalThis.mysql[key] = new NativeProxy(globalThis.mysql[key], proxyHandler);
      }
    }
    delete globalThis.__finalizeMysqlSurface;
    globalThis.Proxy = undefined;
  };
`;

function reviveBuffers(obj: unknown): unknown {
  if (obj === null || typeof obj !== "object") return obj;
  if (Array.isArray(obj)) return obj.map((item) => reviveBuffers(item));
  const record = obj as Record<string, unknown>;
  if (record["type"] === "Buffer" && Array.isArray(record["data"])) {
    return Buffer.from(record["data"] as number[]);
  }
  const revived: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    revived[k] = reviveBuffers(v);
  }
  return revived;
}

export async function executeMysqlIsolate(
  ivmLib: typeof ivm,
  code: string,
  apiBindings: Record<string, unknown>,
  effectiveTimeout: number,
  memoryLimitMb: number,
): Promise<SandboxResult & { logs: string[] }> {
  const isolate = new ivmLib.Isolate({ memoryLimit: memoryLimitMb });
  let context: ivm.Context | undefined;
  let logRef: ivm.Reference<unknown> | undefined;
  let script: ivm.Script | undefined;
  const refCleanup: ivm.Reference<unknown>[] = [];
  const logs: string[] = [];

  const startTime = performance.now();
  let result: unknown;
  let success = true;
  let errorMsg: string | undefined;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let isTimedOut = false;
  let scriptPromise: Promise<unknown> | undefined;

  try {
    context = isolate.createContextSync();
    const jail = context.global;
    jail.setSync("global", jail.derefInto());

    logRef = new ivmLib.Reference((level: string, ...args: unknown[]) => {
      const msg = args
        .map((a) =>
          typeof a === "object" && a !== null ? JSON.stringify(a) : String(a),
        )
        .join(" ");
      logs.push(level === "LOG" ? msg : `[${level}] ${msg}`);
    });

    context.evalClosureSync(SANDBOX_SETUP_CLOSURE, [logRef]);

    let rpcCount = 0;
    const MAX_RPC_CALLS = 1000;
    const closureRefs: ivm.Reference<unknown>[] = [];
    let batchedClosureBody = "";

    const makeRpcRef = (
      fn: (...args: unknown[]) => Promise<unknown>,
      methodLabel: string,
    ): number => {
      const fnRef = new ivmLib.Reference(async (...args: unknown[]) => {
        try {
          if (++rpcCount > MAX_RPC_CALLS) {
            return {
              __isHostError: true,
              message: `RateLimitError: QuotaExceededError: Maximum number of host tool calls (${String(MAX_RPC_CALLS)}) exceeded (attempted call ${String(rpcCount)}).`,
            };
          }
          const revivedArgs = reviveBuffers(args) as unknown[];
          const res = await fn(...revivedArgs);
          const parsed: unknown = JSON.parse(
            JSON.stringify(res, (_k, v: unknown) =>
              typeof v === "bigint" ? v.toString() : v,
            ),
          );

          const isDDLTool = [
            "enableVersioning",
            "disableVersioning",
            "createTrigger",
            "dropTrigger",
            "createIndex",
            "dropIndex",
            "dropTable",
            "renameTable",
            "truncateTable",
          ].includes(methodLabel);
          let isDDLQuery = false;
          if (["readQuery", "writeQuery", "execute"].includes(methodLabel)) {
            const firstArg = args[0];
            let sql = "";
            if (typeof firstArg === "string") {
              sql = firstArg;
            } else if (firstArg !== null && typeof firstArg === "object") {
              const record = firstArg as Record<string, unknown>;
              if (typeof record["query"] === "string") sql = record["query"];
              else if (typeof record["sql"] === "string") sql = record["sql"];
            }
            if (sql !== "" && /^\s*(CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/i.test(sql)) {
              isDDLQuery = true;
            }
          }
          if (isDDLTool || isDDLQuery) {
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

    for (const [groupName, groupValue] of Object.entries(apiBindings)) {
      if (typeof groupValue === "object" && groupValue !== null) {
        batchedClosureBody += `globalThis.mysql[${JSON.stringify(groupName)}] = {};\n`;
        for (const [methodName, methodFn] of Object.entries(
          groupValue as Record<string, unknown>,
        )) {
          if (typeof methodFn === "function") {
            const idx = makeRpcRef(
              methodFn as (...args: unknown[]) => Promise<unknown>,
              methodName,
            );
            batchedClosureBody += `{
              const ref = $${String(idx)};
              globalThis.mysql[${JSON.stringify(groupName)}][${JSON.stringify(methodName)}] = (...args) => {
                const safeArgs = JSON.parse(JSON.stringify(args, globalThis.__sandbox_replacer));
                const promise = ref.apply(undefined, safeArgs, { arguments: { copy: true }, result: { promise: true, copy: true } }).then(res => {
                  if (res && typeof res === 'object' && res.__isHostError) throw new Error(res.message);
                  return globalThis.wrapResult(globalThis.__revive_sandbox_buffers(res));
                });
                return globalThis.wrapPromise(promise, ${JSON.stringify(methodName)});
              };
            }\n`;
          }
        }
      } else if (typeof groupValue === "function") {
        const idx = makeRpcRef(
          groupValue as (...args: unknown[]) => Promise<unknown>,
          groupName,
        );
        batchedClosureBody += `{
          const ref = $${String(idx)};
          globalThis.mysql[${JSON.stringify(groupName)}] = (...args) => {
            const safeArgs = JSON.parse(JSON.stringify(args, globalThis.__sandbox_replacer));
            const promise = ref.apply(undefined, safeArgs, { arguments: { copy: true }, result: { promise: true, copy: true } }).then(res => {
              if (res && typeof res === 'object' && res.__isHostError) throw new Error(res.message);
              return globalThis.wrapResult(globalThis.__revive_sandbox_buffers(res));
            });
            return globalThis.wrapPromise(promise, ${JSON.stringify(groupName)});
          };
        }\n`;
      }
    }

    batchedClosureBody += `globalThis.__finalizeMysqlSurface();\n`;
    context.evalClosureSync(batchedClosureBody, closureRefs);

    const wrappedCode = `(async () => {
      const Buffer = globalThis.Buffer;
      const TextEncoder = globalThis.TextEncoder;
      const TextDecoder = globalThis.TextDecoder;
      const atob = globalThis.atob;
      const btoa = globalThis.btoa;
      try {
        const __sandbox_result = await (async () => { ${transformAutoReturn(code)} })();
        const __sandbox_str = JSON.stringify(__sandbox_result, globalThis.__sandbox_replacer);
        return { __isIsolateSuccess: true, data: __sandbox_str === undefined ? undefined : JSON.parse(__sandbox_str) };
      } catch (e) {
        return { __isIsolateSuccess: false, message: e && e.message ? String(e.message) : String(e) };
      }
    })()`;

    script = isolate.compileScriptSync(wrappedCode, {
      filename: `code-mode-${crypto.randomUUID()}.js`,
    });
    isTimedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        isTimedOut = true;
        reject(new Error("Script execution timed out."));
      }, effectiveTimeout);
    });

    scriptPromise = script.run(context, {
      timeout: effectiveTimeout,
      promise: true,
      copy: true,
    });
    scriptPromise.catch(() => undefined);

    let isolateRes:
      | { __isIsolateSuccess?: boolean; data?: unknown; message?: string }
      | undefined;
    try {
      isolateRes = (await Promise.race([
        scriptPromise,
        timeoutPromise,
      ])) as typeof isolateRes;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    }
    if (isolateRes?.__isIsolateSuccess === false) {
      throw new Error(isolateRes.message ?? "Unknown isolate error");
    }
    result = isolateRes?.__isIsolateSuccess ? isolateRes.data : isolateRes;
  } catch (error: unknown) {
    success = false;
    errorMsg = error instanceof Error ? error.message : String(error);
  } finally {
    for (const ref of refCleanup) {
      try {
        ref.release();
      } catch {
        /* ignore */
      }
    }
    try {
      logRef?.release();
    } catch {
      /* ignore */
    }
    try {
      script?.release();
    } catch {
      /* ignore */
    }
    try {
      context?.release();
    } catch {
      /* ignore */
    }
    try {
      if (isTimedOut && scriptPromise) {
        void scriptPromise.finally(() => {
          try {
            isolate.dispose();
          } catch {
            /* ignore */
          }
        });
      } else {
        isolate.dispose();
      }
    } catch {
      /* ignore */
    }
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
