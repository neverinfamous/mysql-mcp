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

  const sandboxReplacer = function(k, v) {
    if (typeof v === "bigint") {
      return v.toString();
    }
    if (v instanceof Error) {
      return { name: v.name, message: v.message };
    }
    if (this && this[k] instanceof Uint8Array) {
      return { type: "Buffer", data: Array.from(this[k]) };
    }
    return v;
  };
  globalThis.__sandbox_replacer = sandboxReplacer;

  globalThis.__safe_stringify = function(value) {
    const ancestors = [];
    return JSON.stringify(value, function(k, v) {
      if (typeof v === "bigint") return v.toString();
      if (v instanceof Error) return { name: v.name, message: v.message };
      if (this && this[k] instanceof Uint8Array) {
        return { type: "Buffer", data: Array.from(this[k]) };
      }
      if (typeof v === "object" && v !== null) {
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
          ancestors.pop();
        }
        if (ancestors.includes(v)) {
          return "[Circular]";
        }
        ancestors.push(v);
      }
      return v;
    });
  };

  globalThis.__utf8_byte_length = function(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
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

  const reviveSandboxBuffers = function(obj) {
    if (obj === null || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map(item => reviveSandboxBuffers(item));
    if (obj.type === "Buffer" && Array.isArray(obj.data)) {
      return globalThis.Buffer.from(obj.data);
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

  const MAX_LOG_ENTRIES = 1000;
  const MAX_LOG_LINE_LENGTH = 4096;
  let isolateLogCount = 0;

  const truncateLogStr = (str, maxLen) =>
    str.length > maxLen ? str.slice(0, maxLen) + "...[TRUNCATED]" : str;

  const stringifyArg = (a) => {
    try {
      if (typeof a === "object" && a !== null) {
        return truncateLogStr(globalThis.__safe_stringify(a) ?? String(a), MAX_LOG_LINE_LENGTH);
      }
      return truncateLogStr(String(a), MAX_LOG_LINE_LENGTH);
    } catch {
      return truncateLogStr(String(a), MAX_LOG_LINE_LENGTH);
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
        msg = msg.slice(0, MAX_LOG_LINE_LENGTH) + "...[TRUNCATED]";
        break;
      }
    }
    logRef.applyIgnored(undefined, [level, msg], { arguments: { copy: true } });
  };

  globalThis.console = {
    log: (...args) => emitLog("LOG", args),
    error: (...args) => emitLog("ERROR", args),
    warn: (...args) => emitLog("WARN", args),
    info: (...args) => emitLog("INFO", args),
    debug: (...args) => emitLog("DEBUG", args),
  };

  const NativeProxy = globalThis.Proxy;
  globalThis.wrapResult = function(result) {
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
      if (!Array.isArray(result)) {
        return new NativeProxy(result, {
          get(target, prop) {
            if (prop in target) return target[prop];
            const searchObj = (target.data && typeof target.data === "object") ? target.data : target;
            if (typeof prop === "string" && prop in searchObj) return searchObj[prop];
            if (prop === Symbol.iterator) {
              const arrayKeys = Object.keys(searchObj).filter(k => Array.isArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ["rows", "columns", "tables", "results", "items", "entries", "keys"].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                return function* () { yield* searchObj[targetKey]; };
              }
            }
            if (typeof prop === "string" && ["map", "filter", "reduce", "forEach", "find", "some", "every", "flatMap", "slice", "length"].includes(prop)) {
              const arrayKeys = Object.keys(searchObj).filter(k => Array.isArray(searchObj[k]));
              const targetKey = arrayKeys.find(k => ["rows", "columns", "tables", "results", "items", "entries", "keys"].includes(k)) || arrayKeys[0];
              if (targetKey !== undefined) {
                const arr = searchObj[targetKey];
                if (prop === "length") return arr.length;
                const method = arr[prop];
                if (typeof method === "function") return (...args) => method.apply(arr, args);
              }
              const keys = Object.keys(searchObj).join(", ") || "none";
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
