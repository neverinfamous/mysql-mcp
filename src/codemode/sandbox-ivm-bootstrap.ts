/**
 * mysql-mcp - V8 Isolate Bootstrap Script & Binding Serialization Builders
 *
 * Pure JS bootstrap templates executed inside `isolated-vm` via async
 * `context.evalClosure` / `Isolate.createSnapshot`. Zero host `ivm.Reference` globals are exposed.
 */

import {
  SANDBOX_POLYFILLS_JS,
  SANDBOX_FORMAT_LOG_JS,
  SANDBOX_MANIFEST_BINDER_JS,
} from "./sandbox-ivm-polyfills.js";

const SANDBOX_BOOTSTRAP_BODY = `
${SANDBOX_POLYFILLS_JS}

  const nativeFnCall = Function.prototype.call;
  const nativeApply = Reflect.apply;
  const nativeStrSlice = String.prototype.slice;
  const nativeStrCharCodeAt = String.prototype.charCodeAt;
  const nativeStrReplace = String.prototype.replace;
  const nativeRegexTest = RegExp.prototype.test;
  const nativeRegexExec = RegExp.prototype.exec;
  const nativeSymbolReplace = RegExp.prototype[Symbol.replace];
  const nativeArrayIsArray = Array.isArray;
  const nativeArrayFrom = Array.from;
  const nativeArrayIncludes = Array.prototype.includes;
  const nativeArrayPop = Array.prototype.pop;
  const nativeArrayPush = Array.prototype.push;
  const nativeHasOwn = Object.prototype.hasOwnProperty;
  const nativeJsonStringify = JSON.stringify;
  const nativeJsonParse = JSON.parse;
  const nativeObjectKeys = Object.keys;
  const nativeDefineProperty = Object.defineProperty;
  const nativeDefineProperties = Object.defineProperties;
  const nativeSetPrototypeOf = Object.setPrototypeOf;
  const nativeObjectGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeString = String;
  const nativeNumber = Number;
  const nativeNumToString = Number.prototype.toString;
  const symReplace = Symbol.replace;
  const PIN_FLAG_PROPS = ["global", "unicode", "ignoreCase", "multiline", "dotAll", "sticky", "flags"];
  // [INVARIANT]: Capture and pin intrinsics/regex methods non-writable/non-configurable before user code runs so prototype pollution cannot bypass redaction.
  const pinRegex = (re) => {
    nativeDefineProperty(re, "exec", { value: nativeRegexExec, writable: false, configurable: false });
    nativeDefineProperty(re, symReplace, { value: nativeSymbolReplace, writable: false, configurable: false });
    for (let i = 0; i < PIN_FLAG_PROPS.length; i++) {
      const k = PIN_FLAG_PROPS[i];
      nativeDefineProperty(re, k, { value: re[k], writable: false, configurable: false });
    }
    return re;
  };
  const SAFE_TOKEN_KEYS_RE = pinRegex(/^(?:token_?estimate|tokens|tokenizer)$/i);
  const SENSITIVE_KEY_RE = pinRegex(
    /password|passwd|pwd|authentication_string|secret|token|authorization|apikey|api[_-]key|accesstoken|access[_-]?token|access[_-]?key|accesskey|refreshtoken|refresh[_-]?token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private[_-]key|privatekey|signing[_-]?key|signingkey|master[_-]?key|masterkey|dsn|connectionstring|connection_string|ssl[_-]key|sslkey|passphrase/i,
  );

  const strSlice = (s, start, end) => nativeApply(nativeStrSlice, s, [start, end]);
  const strReplace = (s, pat, rep) => nativeApply(nativeSymbolReplace, pat, [s, rep]);
  const regexTest = (re, s) => nativeApply(nativeRegexExec, re, [s]) !== null;
  const callCharCodeAt = nativeFnCall.bind(nativeStrCharCodeAt);
  const callArrayPop = nativeFnCall.bind(nativeArrayPop);
  const callArrayPush = nativeFnCall.bind(nativeArrayPush);
  const CRED_URI_RE = pinRegex(
    /(\\b(?:mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb|amqp|https?|ftp):\\/\\/[^:\\s/@"']{0,64}:)([^\\s/"']{1,256})(@[^\\s/"'@]{1,256}|\\.\\.\\.$|$)/gi,
  );
  const CRED_PORT_RE = pinRegex(/^\\d{1,5}$/);
  const AUTH_HDR_RE = pinRegex(/\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]+/gi);
  const JSON_KEY_RE = pinRegex(/"([a-zA-Z0-9_-]{1,64})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)/g);
  const credUriReplacer = (full, p, cred, suf) =>
    suf && suf[0] === "@" ? p + "[REDACTED]" + suf : (regexTest(CRED_PORT_RE, cred) ? full : p + "[REDACTED]" + suf);
  const jsonKeyReplacer = (full, key) =>
    regexTest(SAFE_TOKEN_KEYS_RE, key) || !regexTest(SENSITIVE_KEY_RE, key) ? full : '"' + key + '":"[REDACTED]"';
  const redactPreviewStr = (s) => {
    const r1 = strReplace(s, CRED_URI_RE, credUriReplacer);
    const r2 = strReplace(r1, AUTH_HDR_RE, "$1 [REDACTED]");
    return strReplace(r2, JSON_KEY_RE, jsonKeyReplacer);
  };

  const safeStringify = function(value, redactSensitive) {
    const ancestors = [];
    const ancestorSet = new Set();
    return nativeJsonStringify(value, function(k, v) {
      if (redactSensitive && k && regexTest(SENSITIVE_KEY_RE, k) && !regexTest(SAFE_TOKEN_KEYS_RE, k) && v !== undefined && v !== null) {
        return "[REDACTED]";
      }
      if (typeof v === "bigint") return nativeString(v);
      if (v instanceof Error) return { name: v.name, message: redactSensitive ? redactPreviewStr(nativeString(v.message)) : v.message };
      if (typeof v === "object" && v !== null && this && this[k] instanceof Uint8Array && !(globalThis.Buffer && this[k] instanceof globalThis.Buffer)) {
        return { type: "Buffer", data: nativeArrayFrom(this[k]) };
      }
      if (typeof v === "string" && redactSensitive) {
        return redactPreviewStr(v);
      }
      if (typeof v === "object" && v !== null) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          const popped = callArrayPop(ancestors);
          if (popped !== undefined) ancestorSet.delete(popped);
        }
        if (ancestorSet.has(v)) {
          return "[Circular]";
        }
        callArrayPush(ancestors, v);
        ancestorSet.add(v);
      }
      return v;
    });
  };
  nativeDefineProperty(globalThis, "__safe_stringify", {
    value: safeStringify,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const utf8ByteLength = function(str, maxLimit) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = callCharCodeAt(str, i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = callCharCodeAt(str, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          if (maxLimit !== undefined && bytes > maxLimit) {
            return bytes;
          }
          continue;
        }
        bytes += 3;
      } else {
        bytes += 3;
      }
      if (maxLimit !== undefined && bytes > maxLimit) {
        return bytes;
      }
    }
    return bytes;
  };
  nativeDefineProperty(globalThis, "__utf8_byte_length", {
    value: utf8ByteLength,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  nativeDefineProperty(globalThis.Buffer.prototype, "toJSON", {
    value: function() {
      return { type: "Buffer", data: nativeArrayFrom(this) };
    },
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const wrappedProxyTargets = new WeakMap();

  const escapeJsonString = (s) => {
    let out = '"';
    for (let i = 0; i < s.length; i++) {
      const code = callCharCodeAt(s, i);
      if (code === 34) out += '\\\\"';
      else if (code === 92) out += '\\\\\\\\';
      else if (code === 8) out += '\\\\b';
      else if (code === 12) out += '\\\\f';
      else if (code === 10) out += '\\\\n';
      else if (code === 13) out += '\\\\r';
      else if (code === 9) out += '\\\\t';
      else if (code < 32) out += '\\\\u00' + (code < 16 ? '0' : '') + nativeApply(nativeNumToString, code, [16]);
      else out += strSlice(s, i, i + 1);
    }
    return out + '"';
  };
  const buildTruncatedJson = (origSize, maxLen, preview) =>
    '{"_truncated":true,"_originalSize":' +
    nativeString(nativeNumber(origSize)) +
    ',"_maxSize":' +
    nativeString(nativeNumber(maxLen)) +
    ',"preview":' +
    escapeJsonString(preview) +
    "}";

  const nullProto = (obj) => nativeSetPrototypeOf(obj, null);

  const finalizeResult = function(value, maxSize) {
    const unwrapped =
      value !== null && typeof value === "object" && wrappedProxyTargets.has(value)
        ? wrappedProxyTargets.get(value)
        : value;
    if (unwrapped === undefined) {
      return nullProto({ __isIsolateSuccess: true });
    }
    let rawStr;
    if (
      !(unwrapped instanceof Error) &&
      !(
        typeof unwrapped === "object" &&
        unwrapped !== null &&
        unwrapped instanceof Uint8Array &&
        !(unwrapped instanceof globalThis.Buffer)
      )
    ) {
      try {
        rawStr = nativeJsonStringify(unwrapped);
      } catch {
        // Fallback to safeStringify on BigInt/circular/proxy errors
      }
    }
    if (rawStr === undefined) {
      rawStr = safeStringify(unwrapped, false);
    }
    if (rawStr === undefined) {
      return nullProto({ __isIsolateSuccess: true });
    }
    if (rawStr.length > maxSize) {
      const previewSlice = redactPreviewStr(strSlice(rawStr, 0, 1000)) + "...";
      return nullProto({ __isIsolateSuccess: true, dataJson: buildTruncatedJson(rawStr.length, maxSize, previewSlice) });
    }
    if (rawStr.length * 3 > maxSize) {
      const byteSize = utf8ByteLength(rawStr, maxSize);
      if (byteSize > maxSize) {
        const previewSlice = redactPreviewStr(strSlice(rawStr, 0, 1000)) + "...";
        return nullProto({ __isIsolateSuccess: true, dataJson: buildTruncatedJson(byteSize, maxSize, previewSlice) });
      }
    }
    return nullProto({ __isIsolateSuccess: true, dataJson: rawStr });
  };

  const finalizeError = function(e) {
    try {
      const rawErr = e && e.message ? nativeString(e.message) : nativeString(e);
      const message = rawErr.length > 16384 ? strSlice(rawErr, 0, 16384) + "...[TRUNCATED]" : rawErr;
      return nullProto({ __isIsolateSuccess: false, message });
    } catch {
      return nullProto({ __isIsolateSuccess: false, message: "Unhandled non-serializable error in sandbox" });
    }
  };

  nativeDefineProperty(globalThis, "__sandbox_finalize", {
    value: finalizeResult,
    writable: false,
    configurable: false,
    enumerable: false,
  });
  nativeDefineProperty(globalThis, "__sandbox_finalize_error", {
    value: finalizeError,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const MAX_REVIVE_DEPTH = 32;
  const reviveSandboxBuffers = function(obj, depth = 0) {
    if (depth >= MAX_REVIVE_DEPTH || obj === null || typeof obj !== "object") return obj;
    if (nativeArrayIsArray(obj)) {
      let cloned = null;
      for (let i = 0; i < obj.length; i++) {
        const item = obj[i];
        const next = reviveSandboxBuffers(item, depth + 1);
        if (next !== item) {
          if (cloned === null) cloned = obj.slice();
          cloned[i] = next;
        }
      }
      return cloned === null ? obj : cloned;
    }
    if (obj.type === "Buffer" && nativeArrayIsArray(obj.data)) {
      return globalThis.Buffer.from(obj.data);
    }
    let revived = null;
    const keys = nativeObjectKeys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "__proto__") continue;
      const orig = obj[k];
      const next = reviveSandboxBuffers(orig, depth + 1);
      if (next !== orig) {
        if (revived === null) {
          revived = {};
          for (let j = 0; j < keys.length; j++) {
            const copyKey = keys[j];
            if (copyKey !== "__proto__" && copyKey !== k) {
              revived[copyKey] = obj[copyKey];
            }
          }
        }
        revived[k] = next;
      }
    }
    return revived === null ? obj : revived;
  };
  nativeDefineProperty(globalThis, "__revive_sandbox_buffers", {
    value: reviveSandboxBuffers,
    writable: false,
    configurable: false,
    enumerable: false,
  });

  const MAX_LOG_ENTRIES = 1000;
  const MAX_LOG_LINE_LENGTH = 4096;
  let isolateLogCount = 0;

  const truncateLogStr = (str, maxLen) =>
    str.length > maxLen ? strSlice(str, 0, maxLen) + "...[TRUNCATED]" : str;

${SANDBOX_FORMAT_LOG_JS}

  const stringifyArg = (a) => {
    try {
      if (typeof a === "object" && a !== null) {
        const formatted = formatBoundedLog(a, MAX_LOG_LINE_LENGTH + 1);
        return truncateLogStr(formatted || nativeString(a), MAX_LOG_LINE_LENGTH);
      }
      return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
    } catch {
      return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
    }
  };

  let activeLogRef = null;
  const emitLog = (level, args) => {
    if (activeLogRef === null) return;
    if (isolateLogCount >= MAX_LOG_ENTRIES) {
      if (isolateLogCount === MAX_LOG_ENTRIES) {
        isolateLogCount++;
        activeLogRef.applyIgnored(
          undefined,
          ["WARN", "Log output limit exceeded; remaining logs truncated"],
          { arguments: { copy: true } },
        );
      }
      return;
    }
    isolateLogCount++;
    let msg = "";
    for (let i = 0; i < args.length; i++) {
      if (i > 0) msg += " ";
      msg += stringifyArg(args[i]);
      if (msg.length > MAX_LOG_LINE_LENGTH) {
        msg = strSlice(msg, 0, MAX_LOG_LINE_LENGTH) + "...[TRUNCATED]";
        break;
      }
    }
    activeLogRef.applyIgnored(undefined, [level, msg], { arguments: { copy: true } });
  };

  nativeDefineProperty(globalThis, "console", {
    value: Object.freeze({
      log: (...args) => emitLog("LOG", args),
      error: (...args) => emitLog("ERROR", args),
      warn: (...args) => emitLog("WARN", args),
      info: (...args) => emitLog("INFO", args),
      debug: (...args) => emitLog("DEBUG", args),
    }),
    writable: false,
    configurable: false,
    enumerable: true,
  });

  globalThis.__installConsole = function(logRef) {
    activeLogRef = logRef;
  };

  const NativeProxy = globalThis.Proxy;
  const FAILED_RESULT_PASSTHROUGH = new Set([
    "then", "catch", "finally", "constructor", "prototype", "toJSON", "isError",
  ]);
  const PREFERRED_ARRAY_KEYS = new Set(["rows", "columns", "tables", "results", "items", "entries", "keys"]);
  const ARRAY_PROXY_METHODS = new Set([
    "map", "filter", "reduce", "forEach", "find", "some", "every", "flatMap", "slice", "length",
  ]);
  const PROMISE_PASSTHROUGH = new Set(["constructor", "toString", "valueOf", "toJSON"]);

  const failedResultHandler = {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === "string" && !FAILED_RESULT_PASSTHROUGH.has(prop)) {
        const errVal = target.error;
        const errorMsg = typeof errVal === "string" ? errVal : "Unknown error";
        throw new Error("Attempted to access missing property '" + prop + "' on a failed operation. API Error: " + errorMsg);
      }
      return undefined;
    },
  };

  const resolvedArrayKeyCache = new WeakMap();
  const resolvePreferredArrayKey = (searchObj) => {
    if (resolvedArrayKeyCache.has(searchObj)) {
      return resolvedArrayKeyCache.get(searchObj);
    }
    let fallbackKey = undefined;
    let targetKey = undefined;
    const keys = nativeObjectKeys(searchObj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (nativeArrayIsArray(searchObj[k])) {
        if (fallbackKey === undefined) fallbackKey = k;
        if (PREFERRED_ARRAY_KEYS.has(k)) { targetKey = k; break; }
      }
    }
    const resolved = targetKey ?? fallbackKey ?? null;
    resolvedArrayKeyCache.set(searchObj, resolved);
    return resolved;
  };

  const successResultHandler = {
    get(target, prop) {
      if (prop in target) {
        const val = target[prop];
        return typeof val === "function" ? val.bind(target) : val;
      }
      const searchObj = (target.data && typeof target.data === "object") ? target.data : target;
      if (prop === Symbol.iterator && nativeArrayIsArray(searchObj)) {
        return function* () { yield* searchObj; };
      }
      if (typeof prop === "string" && prop in searchObj) {
        const val = searchObj[prop];
        return typeof val === "function" ? val.bind(searchObj) : val;
      }
      if (prop === Symbol.iterator) {
        const resolved = resolvePreferredArrayKey(searchObj);
        if (resolved !== null) {
          return function* () { yield* searchObj[resolved]; };
        }
      }
      if (typeof prop === "string" && ARRAY_PROXY_METHODS.has(prop)) {
        const resolved = resolvePreferredArrayKey(searchObj);
        if (resolved !== null) {
          const arr = searchObj[resolved];
          if (prop === "length") return arr.length;
          const method = arr[prop];
          if (typeof method === "function") return (...args) => method.apply(arr, args);
        }
        const keyNames = nativeObjectKeys(searchObj).join(", ") || "none";
        throw new TypeError("CodeMode Non-Array Proxy Error: Attempted to call Array method '" + prop + "' on an Object. Keys available: " + keyNames);
      }
      return undefined;
    },
  };

  const wrapResultFn = function(result) {
    if (result !== null && result !== undefined && typeof result === "object") {
      if ("success" in result && result.success === false) {
        const proxy = new NativeProxy(result, failedResultHandler);
        wrappedProxyTargets.set(proxy, result);
        return proxy;
      }
      if (!nativeArrayIsArray(result)) {
        const proxy = new NativeProxy(result, successResultHandler);
        wrappedProxyTargets.set(proxy, result);
        return proxy;
      }
    }
    return result;
  };
  nativeDefineProperty(globalThis, "wrapResult", { value: wrapResultFn, writable: false, configurable: false, enumerable: false });

  const promiseMethodNames = new WeakMap();
  const promiseProxyHandler = {
    get(target, prop) {
      if (prop === "then") return target.then.bind(target);
      if (prop === "catch") return target.catch.bind(target);
      if (prop === "finally") return target.finally.bind(target);
      if (typeof prop === "string" && !PROMISE_PASSTHROUGH.has(prop)) {
        const methodName = promiseMethodNames.get(target) || "method";
        throw new Error("Attempted to access property '" + prop + "' on a Promise object. Did you forget to 'await' the tool call? (e.g. const result = await mysql.group." + methodName + "(...))");
      }
      return Reflect.get(target, prop);
    }
  };
  const wrapPromiseFn = function(promise, methodName) {
    promiseMethodNames.set(promise, methodName);
    return new NativeProxy(promise, promiseProxyHandler);
  };
  nativeDefineProperty(globalThis, "wrapPromise", { value: wrapPromiseFn, writable: false, configurable: false, enumerable: false });

${SANDBOX_MANIFEST_BINDER_JS}
`;

export const SANDBOX_SNAPSHOT_CODE = `"use strict";\n(() => {\n${SANDBOX_BOOTSTRAP_BODY}\n})();\n`;

export const SANDBOX_ATTACH_AND_BIND_CLOSURE = `
  "use strict";
  globalThis.__installConsole($0);
  delete globalThis.__installConsole;
  globalThis.__bindMysqlManifest($1, $2);
`;

export const SANDBOX_SETUP_AND_BIND_CLOSURE = `
  "use strict";
${SANDBOX_BOOTSTRAP_BODY}
  globalThis.__installConsole($0);
  delete globalThis.__installConsole;
  globalThis.__bindMysqlManifest($1, $2);
`;
