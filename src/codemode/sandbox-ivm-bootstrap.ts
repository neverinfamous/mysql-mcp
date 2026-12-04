/**
 * mysql-mcp - V8 Isolate Bootstrap Script & Binding Serialization Builders
 *
 * Pure JS bootstrap templates executed inside `isolated-vm` via private
 * `evalClosureSync` scopes. Zero host `ivm.Reference` globals are exposed.
 */

export const SANDBOX_SETUP_CLOSURE = `
  "use strict";
  const logRef = $0;

  const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  globalThis.btoa = function(input) {
    const str = String(input);
    let out = "";
    for (let i = 0; i < str.length; i += 3) {
      const c1 = str.charCodeAt(i);
      const hasC2 = i + 1 < str.length;
      const c2 = hasC2 ? str.charCodeAt(i + 1) : 0;
      const hasC3 = i + 2 < str.length;
      const c3 = hasC3 ? str.charCodeAt(i + 2) : 0;
      if (c1 > 0xff || c2 > 0xff || c3 > 0xff) {
        throw new Error("'btoa' failed: The string to be encoded contains characters outside of the Latin1 range.");
      }
      const triplet = (c1 << 16) | (c2 << 8) | c3;
      out += BASE64_CHARS.charAt((triplet >> 18) & 63);
      out += BASE64_CHARS.charAt((triplet >> 12) & 63);
      out += hasC2 ? BASE64_CHARS.charAt((triplet >> 6) & 63) : "=";
      out += hasC3 ? BASE64_CHARS.charAt(triplet & 63) : "=";
    }
    return out;
  };

  globalThis.atob = function(input) {
    const clean = String(input).replace(/[\\t\\n\\f\\r ]+/g, "");
    if (clean.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(clean)) {
      throw new Error("'atob' failed: The string to be decoded is not correctly encoded.");
    }
    const padIdx = clean.indexOf("=");
    if (padIdx !== -1 && (padIdx < clean.length - 2 || (padIdx === clean.length - 2 && clean.charAt(clean.length - 1) !== "="))) {
      throw new Error("'atob' failed: Invalid base64 padding.");
    }
    let out = "";
    for (let i = 0; i < clean.length; i += 4) {
      const c1 = BASE64_CHARS.indexOf(clean.charAt(i));
      const c2 = BASE64_CHARS.indexOf(clean.charAt(i + 1));
      const ch3 = clean.charAt(i + 2);
      const ch4 = clean.charAt(i + 3);
      const c3 = ch3 === "=" ? 0 : BASE64_CHARS.indexOf(ch3);
      const c4 = ch4 === "=" ? 0 : BASE64_CHARS.indexOf(ch4);
      const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
      out += String.fromCharCode((triplet >> 16) & 0xff);
      if (ch3 !== "=") out += String.fromCharCode((triplet >> 8) & 0xff);
      if (ch4 !== "=") out += String.fromCharCode(triplet & 0xff);
    }
    return out;
  };

  globalThis.TextEncoder = class TextEncoder {
    encode(str) {
      const out = [];
      let p = 0;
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

  globalThis.Buffer = class Buffer extends Uint8Array {
    static from(data, encoding) {
      if (typeof data === "string") {
        if (encoding === "hex") {
          const arr = new Uint8Array(Math.floor(data.length / 2));
          for (let i = 0; i < arr.length * 2; i += 2) {
            arr[i / 2] = parseInt(data.substring(i, i + 2), 16);
          }
          return new Buffer(arr);
        } else if (encoding === "base64") {
          const raw = globalThis.atob(data);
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
      if (data && data.type === "Buffer" && Array.isArray(data.data)) {
        return new Buffer(data.data);
      }
      throw new TypeError("Unsupported Buffer.from arguments in sandbox");
    }
    static isBuffer(obj) {
      return obj instanceof Buffer || (obj !== null && typeof obj === "object" && obj.type === "Buffer");
    }
    toString(encoding) {
      if (encoding === "hex") {
        return Array.from(this).map(b => b.toString(16).padStart(2, "0")).join("");
      }
      if (encoding === "base64") {
        let bin = "";
        for (let i = 0; i < this.length; i++) {
          bin += String.fromCharCode(this[i]);
        }
        return globalThis.btoa(bin);
      }
      const decoder = new globalThis.TextDecoder();
      return decoder.decode(this);
    }
  };

  const nativeFnCall = Function.prototype.call;
  const nativeApply = Reflect.apply;
  const nativeStrSlice = String.prototype.slice;
  const nativeStrCharCodeAt = String.prototype.charCodeAt;
  const nativeStrReplace = String.prototype.replace;
  const nativeRegexTest = RegExp.prototype.test;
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
  const nativeString = String;
  const SAFE_TOKEN_KEYS_RE = /^(?:token_?estimate|tokens|tokenizer)$/i;
  const SENSITIVE_KEY_RE =
    /password|passwd|pwd|secret|token|authorization|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private_key|dsn|connectionstring|connection_string|ssl_key|passphrase/i;

  const strSlice = (s, start, end) => nativeApply(nativeStrSlice, s, [start, end]);
  const strReplace = (s, pat, rep) => nativeApply(nativeStrReplace, s, [pat, rep]);
  const regexTest = (re, s) => nativeApply(nativeRegexTest, re, [s]);
  const redactPreviewStr = (s) => {
    const r1 = strReplace(
      s,
      /(\\b(?:mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb|amqp|https?|ftp):\\/\\/[^:\\s/@"']{0,64}:)([^\\s/"']{1,256})(@[^\\s/"'@]{1,256}|\\.\\.\\.$|$)/gi,
      (full, p, cred, suf) => (suf && suf[0] === "@" ? p + "[REDACTED]" + suf : (regexTest(/^\\d{1,5}$/, cred) ? full : p + "[REDACTED]" + suf)),
    );
    const r2 = strReplace(r1, /\\b(Bearer|Basic)\\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]");
    return strReplace(
      r2,
      /"([a-zA-Z0-9_-]{1,64})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)/g,
      (full, key) => (regexTest(SAFE_TOKEN_KEYS_RE, key) || !regexTest(SENSITIVE_KEY_RE, key) ? full : '"' + key + '":"[REDACTED]"'),
    );
  };

  const safeStringify = function(value, redactSensitive) {
    const ancestors = [];
    return nativeJsonStringify(value, function(k, v) {
      if (redactSensitive && k && regexTest(SENSITIVE_KEY_RE, k) && !regexTest(SAFE_TOKEN_KEYS_RE, k) && v !== undefined && v !== null) {
        return "[REDACTED]";
      }
      if (typeof v === "bigint") return nativeString(v);
      if (v instanceof Error) return { name: v.name, message: redactSensitive ? redactPreviewStr(nativeString(v.message)) : v.message };
      if (this && this[k] instanceof Uint8Array) {
        return { type: "Buffer", data: nativeArrayFrom(this[k]) };
      }
      if (typeof v === "string" && redactSensitive) {
        return redactPreviewStr(v);
      }
      if (typeof v === "object" && v !== null) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          nativeApply(nativeArrayPop, ancestors, []);
        }
        if (nativeApply(nativeArrayIncludes, ancestors, [v])) {
          return "[Circular]";
        }
        nativeApply(nativeArrayPush, ancestors, [v]);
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

  const utf8ByteLength = function(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = nativeApply(nativeStrCharCodeAt, str, [i]);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = nativeFnCall.call(nativeStrCharCodeAt, str, i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
          continue;
        }
        bytes += 3;
      } else {
        bytes += 3;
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

  const finalizeResult = function(value, maxSize) {
    const rawStr = safeStringify(value, false);
    if (rawStr === undefined) {
      return { __isIsolateSuccess: true, data: undefined };
    }
    if (rawStr.length > maxSize || rawStr.length * 3 > maxSize) {
      const byteSize = utf8ByteLength(rawStr);
      if (byteSize > maxSize) {
        const redactedStr = safeStringify(value, true) ?? rawStr;
        const previewSlice = redactPreviewStr(strSlice(redactedStr, 0, 1000)) + "...";
        return {
          __isIsolateSuccess: true,
          data: {
            _truncated: true,
            _originalSize: byteSize,
            _maxSize: maxSize,
            preview: previewSlice,
          },
        };
      }
    }
    return { __isIsolateSuccess: true, data: nativeJsonParse(rawStr) };
  };

  const finalizeError = function(e) {
    const rawErr = e && e.message ? nativeString(e.message) : nativeString(e);
    const message = rawErr.length > 16384 ? strSlice(rawErr, 0, 16384) + "...[TRUNCATED]" : rawErr;
    return { __isIsolateSuccess: false, message };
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

  const reviveSandboxBuffers = function(obj) {
    if (obj === null || typeof obj !== "object") return obj;
    if (nativeArrayIsArray(obj)) return obj.map(item => reviveSandboxBuffers(item));
    if (obj.type === "Buffer" && nativeArrayIsArray(obj.data)) {
      return globalThis.Buffer.from(obj.data);
    }
    const revived = {};
    for (const k in obj) {
      if (k === "__proto__") continue;
      if (nativeApply(nativeHasOwn, obj, [k])) {
        nativeDefineProperty(revived, k, {
          value: reviveSandboxBuffers(obj[k]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return revived;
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

  const stringifyArg = (a) => {
    try {
      if (typeof a === "object" && a !== null) {
        return truncateLogStr(safeStringify(a, false) ?? nativeString(a), MAX_LOG_LINE_LENGTH);
      }
      return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
    } catch {
      return truncateLogStr(nativeString(a), MAX_LOG_LINE_LENGTH);
    }
  };

  const emitLog = (level, args) => {
    if (isolateLogCount >= MAX_LOG_ENTRIES) {
      if (isolateLogCount === MAX_LOG_ENTRIES) {
        isolateLogCount++;
        logRef.applyIgnored(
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
    logRef.applyIgnored(undefined, [level, msg], { arguments: { copy: true } });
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

  const NativeProxy = globalThis.Proxy;
  const wrapResultFn = function(result) {
    if (result !== null && result !== undefined && typeof result === "object") {
      const isFailed = "success" in result && result.success === false;
      if (isFailed) {
        return new NativeProxy(result, {
          get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === "string" && !["then", "catch", "finally", "constructor", "prototype", "toJSON", "isError"].includes(prop)) {
              const errVal = target.error;
              const errorMsg = typeof errVal === "string" ? errVal : "Unknown error";
              throw new Error("Attempted to access missing property '" + prop + "' on a failed operation. API Error: " + errorMsg);
            }
            return undefined;
          }
        });
      }
      if (!nativeArrayIsArray(result)) {
        return new NativeProxy(result, {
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
              const arrayKeys = nativeObjectKeys(searchObj).filter(k => nativeArrayIsArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ["rows", "columns", "tables", "results", "items", "entries", "keys"].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                return function* () { yield* searchObj[targetKey]; };
              }
            }
            if (typeof prop === "string" && ["map", "filter", "reduce", "forEach", "find", "some", "every", "flatMap", "slice", "length"].includes(prop)) {
              const arrayKeys = nativeObjectKeys(searchObj).filter(k => nativeArrayIsArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ["rows", "columns", "tables", "results", "items", "entries", "keys"].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                const arr = searchObj[targetKey];
                if (prop === "length") return arr.length;
                const method = arr[prop];
                if (typeof method === "function") return (...args) => method.apply(arr, args);
              }
              const keys = nativeObjectKeys(searchObj).join(", ") || "none";
              throw new TypeError("CodeMode Non-Array Proxy Error: Attempted to call Array method '" + prop + "' on an Object. Keys available: " + keys);
            }
            return undefined;
          }
        });
      }
    }
    return result;
  };
  nativeDefineProperty(globalThis, "wrapResult", { value: wrapResultFn, writable: false, configurable: false, enumerable: false });

  const wrapPromiseFn = function(promise, methodName) {
    return new NativeProxy(promise, {
      get(target, prop) {
        if (prop === "then") return target.then.bind(target);
        if (prop === "catch") return target.catch.bind(target);
        if (prop === "finally") return target.finally.bind(target);
        if (typeof prop === "string" && !["constructor", "toString", "valueOf", "toJSON"].includes(prop)) {
          throw new Error("Attempted to access property '" + prop + "' on a Promise object. Did you forget to 'await' the tool call? (e.g. const result = await mysql.group." + methodName + "(...))");
        }
        return Reflect.get(target, prop);
      }
    });
  };
  nativeDefineProperty(globalThis, "wrapPromise", { value: wrapPromiseFn, writable: false, configurable: false, enumerable: false });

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
    const rawMysql = globalThis.mysql;
    for (const key of nativeObjectKeys(rawMysql)) {
      if (typeof rawMysql[key] === "object" && rawMysql[key] !== null) {
        rawMysql[key] = Object.freeze(new NativeProxy(rawMysql[key], proxyHandler));
      }
    }
    const proxiedMysql = Object.freeze(new NativeProxy(rawMysql, proxyHandler));
    nativeDefineProperty(globalThis, "mysql", { value: proxiedMysql, writable: false, configurable: false, enumerable: true });
    delete globalThis.__finalizeMysqlSurface;
    globalThis.Proxy = undefined;
  };
`;
