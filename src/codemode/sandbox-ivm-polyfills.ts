/**
 * mysql-mcp - V8 Isolate Polyfill Templates
 *
 * Extracted from `sandbox-ivm-bootstrap.ts` for modularity.
 * Pure JS polyfills (`btoa`, `atob`, `TextEncoder`, `TextDecoder`, `Buffer`),
 * log formatting (`SANDBOX_FORMAT_LOG_JS`), and manifest binding (`SANDBOX_MANIFEST_BINDER_JS`)
 * embedded into `SANDBOX_BOOTSTRAP_BODY`.
 */

export const SANDBOX_POLYFILLS_JS = `
  const polyFromCharCode = String.fromCharCode;
  const polyApply = Reflect.apply;
  const POLY_CHUNK = 4096;
  const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const BASE64_CHAR_ARR = BASE64_CHARS.split("");
  const BASE64_LOOKUP = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
  }

  globalThis.btoa = function(input) {
    const str = String(input);
    const len = str.length;
    if (len === 0) return "";
    const out = new Array(Math.ceil(len / 3) * 4);
    let o = 0;
    for (let i = 0; i < len; i += 3) {
      const c1 = str.charCodeAt(i);
      const hasC2 = i + 1 < len;
      const c2 = hasC2 ? str.charCodeAt(i + 1) : 0;
      const hasC3 = i + 2 < len;
      const c3 = hasC3 ? str.charCodeAt(i + 2) : 0;
      if (c1 > 0xff || c2 > 0xff || c3 > 0xff) {
        throw new Error("'btoa' failed: The string to be encoded contains characters outside of the Latin1 range.");
      }
      const triplet = (c1 << 16) | (c2 << 8) | c3;
      out[o++] = BASE64_CHAR_ARR[(triplet >> 18) & 63];
      out[o++] = BASE64_CHAR_ARR[(triplet >> 12) & 63];
      out[o++] = hasC2 ? BASE64_CHAR_ARR[(triplet >> 6) & 63] : "=";
      out[o++] = hasC3 ? BASE64_CHAR_ARR[triplet & 63] : "=";
    }
    return out.join("");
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
    const parts = [];
    const chunk = [];
    for (let i = 0; i < clean.length; i += 4) {
      const c1 = BASE64_LOOKUP[clean.charCodeAt(i)] ?? -1;
      const c2 = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1;
      const ch3 = clean.charCodeAt(i + 2);
      const ch4 = clean.charCodeAt(i + 3);
      const c3 = ch3 === 61 ? 0 : (BASE64_LOOKUP[ch3] ?? -1);
      const c4 = ch4 === 61 ? 0 : (BASE64_LOOKUP[ch4] ?? -1);
      const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
      chunk.push((triplet >> 16) & 0xff);
      if (ch3 !== 61) chunk.push((triplet >> 8) & 0xff);
      if (ch4 !== 61) chunk.push(triplet & 0xff);
      if (chunk.length >= POLY_CHUNK) {
        parts.push(polyApply(polyFromCharCode, null, chunk));
        chunk.length = 0;
      }
    }
    if (chunk.length > 0) {
      parts.push(polyApply(polyFromCharCode, null, chunk));
    }
    return parts.length === 1 ? parts[0] : parts.join("");
  };

  globalThis.TextEncoder = class TextEncoder {
    encode(str) {
      const len = str.length;
      const ascii = new Uint8Array(len);
      let i = 0;
      for (; i < len; i++) {
        const c = str.charCodeAt(i);
        if (c >= 128) break;
        ascii[i] = c;
      }
      if (i === len) return ascii;
      let byteLen = i;
      for (let j = i; j < len; j++) {
        const c = str.charCodeAt(j);
        if (c < 128) byteLen += 1;
        else if (c < 2048) byteLen += 2;
        else if (((c & 0xFC00) == 0xD800) && (j + 1) < len && ((str.charCodeAt(j + 1) & 0xFC00) == 0xDC00)) {
          byteLen += 4;
          j++;
        } else {
          byteLen += 3;
        }
      }
      const out = new Uint8Array(byteLen);
      if (i > 0) out.set(ascii.subarray(0, i));
      let p = i;
      for (; i < len; i++) {
        let c = str.charCodeAt(i);
        if (c < 128) out[p++] = c;
        else if (c < 2048) { out[p++] = (c >> 6) | 192; out[p++] = (c & 63) | 128; }
        else if (((c & 0xFC00) == 0xD800) && (i + 1) < len && ((str.charCodeAt(i + 1) & 0xFC00) == 0xDC00)) {
          c = 0x10000 + ((c & 0x03FF) << 10) + (str.charCodeAt(++i) & 0x03FF);
          out[p++] = (c >> 18) | 240; out[p++] = ((c >> 12) & 63) | 128; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        } else {
          out[p++] = (c >> 12) | 224; out[p++] = ((c >> 6) & 63) | 128; out[p++] = (c & 63) | 128;
        }
      }
      return out;
    }
  };

  globalThis.TextDecoder = class TextDecoder {
    decode(arr) {
      const parts = [];
      const chunk = [];
      for (let i = 0; i < arr.length; i++) {
        let c = arr[i];
        if (c < 128) chunk.push(c);
        else if (c > 191 && c < 224) { chunk.push(((c & 31) << 6) | (arr[++i] & 63)); }
        else if (c > 223 && c < 240) { chunk.push(((c & 15) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63)); }
        else {
          c = (((c & 7) << 18) | ((arr[++i] & 63) << 12) | ((arr[++i] & 63) << 6) | (arr[++i] & 63)) - 0x10000;
          chunk.push(0xD800 | (c >> 10), 0xDC00 | (c & 0x3FF));
        }
        if (chunk.length >= POLY_CHUNK) {
          parts.push(polyApply(polyFromCharCode, null, chunk));
          chunk.length = 0;
        }
      }
      if (chunk.length > 0) {
        parts.push(polyApply(polyFromCharCode, null, chunk));
      }
      return parts.length === 1 ? parts[0] : parts.join("");
    }
  };

  const HEX_LUT = Array.from({ length: 256 }, (_, idx) => idx.toString(16).padStart(2, "0"));
  const HEX_NIBBLE_LUT = new Int8Array(128).fill(-1);
  for (let i = 0; i < 10; i++) HEX_NIBBLE_LUT[48 + i] = i;
  for (let i = 0; i < 6; i++) { HEX_NIBBLE_LUT[65 + i] = 10 + i; HEX_NIBBLE_LUT[97 + i] = 10 + i; }

  let sharedTextEncoder;
  let sharedTextDecoder;

  globalThis.Buffer = class Buffer extends Uint8Array {
    static from(data, encoding) {
      if (typeof data === "string") {
        if (encoding === "hex") {
          const byteLen = Math.floor(data.length / 2);
          const buf = new Buffer(byteLen);
          for (let i = 0; i < byteLen; i++) {
            const hiCode = data.charCodeAt(i * 2);
            const loCode = data.charCodeAt(i * 2 + 1);
            const hi = hiCode < 128 ? HEX_NIBBLE_LUT[hiCode] : -1;
            const lo = loCode < 128 ? HEX_NIBBLE_LUT[loCode] : -1;
            buf[i] = hi >= 0 && lo >= 0 ? (hi << 4) | lo : 0;
          }
          return buf;
        } else if (encoding === "base64") {
          const raw = globalThis.atob(data);
          const buf = new Buffer(raw.length);
          for (let i = 0; i < raw.length; i++) {
            buf[i] = raw.charCodeAt(i);
          }
          return buf;
        }
        sharedTextEncoder ??= new globalThis.TextEncoder();
        return new Buffer(sharedTextEncoder.encode(data));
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
        const len = this.length;
        const parts = new Array(len);
        for (let i = 0; i < len; i++) {
          parts[i] = HEX_LUT[this[i]];
        }
        return parts.join("");
      }
      if (encoding === "base64") {
        const len = this.length;
        if (len === 0) return "";
        const out = new Array(Math.ceil(len / 3) * 4);
        let o = 0;
        for (let i = 0; i < len; i += 3) {
          const b1 = this[i];
          const hasB2 = i + 1 < len;
          const b2 = hasB2 ? this[i + 1] : 0;
          const hasB3 = i + 2 < len;
          const b3 = hasB3 ? this[i + 2] : 0;
          const triplet = (b1 << 16) | (b2 << 8) | b3;
          out[o++] = BASE64_CHAR_ARR[(triplet >> 18) & 63];
          out[o++] = BASE64_CHAR_ARR[(triplet >> 12) & 63];
          out[o++] = hasB2 ? BASE64_CHAR_ARR[(triplet >> 6) & 63] : "=";
          out[o++] = hasB3 ? BASE64_CHAR_ARR[triplet & 63] : "=";
        }
        return out.join("");
      }
      sharedTextDecoder ??= new globalThis.TextDecoder();
      return sharedTextDecoder.decode(this);
    }
  };
`;

export const SANDBOX_FORMAT_LOG_JS = `
  const formatBoundedLog = (value, maxLen) => {
    const ancestors = new Set();
    let out = "";
    const pushStr = (s) => {
      if (out.length >= maxLen) return false;
      const rem = maxLen - out.length;
      out += s.length > rem ? strSlice(s, 0, rem) : s;
      return out.length < maxLen;
    };
    const visit = (v) => {
      if (out.length >= maxLen) return;
      if (v === null) { pushStr("null"); return; }
      const t = typeof v;
      if (t === "boolean" || t === "number") { pushStr(nativeString(v)); return; }
      if (t === "bigint") { pushStr(nativeJsonStringify(nativeString(v))); return; }
      if (t === "string") {
        const cap = maxLen - out.length;
        const chunk = v.length > cap ? strSlice(v, 0, cap) : v;
        pushStr(nativeJsonStringify(chunk));
        return;
      }
      if (t !== "object") { pushStr(nativeString(v)); return; }
      if (v instanceof Error) {
        pushStr('{"name":' + nativeJsonStringify(nativeString(v.name)) + ',"message":' + nativeJsonStringify(nativeString(v.message)) + '}');
        return;
      }
      if (ancestors.has(v)) { pushStr('"[Circular]"'); return; }
      ancestors.add(v);
      try {
        if (v instanceof Uint8Array) {
          pushStr('{"type":"Buffer","data":[');
          for (let i = 0; i < v.length && out.length < maxLen; i++) {
            if (i > 0 && !pushStr(",")) break;
            pushStr(nativeString(v[i]));
          }
          pushStr("]}");
          return;
        }
        if (nativeArrayIsArray(v)) {
          pushStr("[");
          for (let i = 0; i < v.length && out.length < maxLen; i++) {
            if (i > 0 && !pushStr(",")) break;
            visit(v[i] === undefined ? null : v[i]);
          }
          pushStr("]");
          return;
        }
        pushStr("{");
        const keys = nativeObjectKeys(v);
        let first = true;
        for (let i = 0; i < keys.length && out.length < maxLen; i++) {
          const k = keys[i];
          const propVal = v[k];
          if (propVal === undefined || typeof propVal === "function" || typeof propVal === "symbol") continue;
          if (!first && !pushStr(",")) break;
          first = false;
          if (!pushStr(nativeJsonStringify(k) + ":")) break;
          visit(propVal);
        }
        pushStr("}");
      } finally {
        ancestors.delete(v);
      }
    };
    visit(value);
    return out;
  };
`;

export const SANDBOX_MANIFEST_BINDER_JS = `
  globalThis.__bindMysqlManifest = function(dispatchRef, manifestJson) {
    const manifest = nativeJsonParse(manifestJson);
    const NativeBuf = globalThis.Buffer;
    const fastRpcArgReplacer = function(k, v) {
      if (typeof v === "bigint") return nativeString(v);
      if (typeof v === "object" && v !== null) {
        if (v instanceof Error) return { name: v.name, message: v.message };
        if (this && this[k] instanceof Uint8Array && !(NativeBuf && this[k] instanceof NativeBuf)) {
          return { type: "Buffer", data: nativeArrayFrom(this[k]) };
        }
      }
      return v;
    };
    const isFastJsonSafe = (v, depth, budget) => {
      if (v === null || typeof v !== "object") return typeof v !== "bigint";
      if (v instanceof Error) return false;
      if (v instanceof Uint8Array) return Boolean(NativeBuf && v instanceof NativeBuf);
      if (depth >= 4 || budget.remaining <= 0) return false;
      budget.remaining -= 1;
      if (Array.isArray(v)) {
        for (let i = 0; i < v.length; i++) {
          const item = v[i];
          if (item !== null && typeof item === "object") {
            if (!isFastJsonSafe(item, depth + 1, budget)) return false;
          } else if (typeof item === "bigint") {
            return false;
          }
        }
        return true;
      }
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
      if (typeof v.toJSON === "function") return false;
      for (const k in v) {
        if (!nativeHasOwn.call(v, k)) continue;
        const val = v[k];
        if (val !== null && typeof val === "object") {
          if (!isFastJsonSafe(val, depth + 1, budget)) return false;
        } else if (typeof val === "bigint") {
          return false;
        }
      }
      return true;
    };
    const serializeRpcArgs = (args) => {
      let safeStr;
      try {
        safeStr = isFastJsonSafe(args, 0, { remaining: 64 })
          ? nativeJsonStringify(args)
          : nativeJsonStringify(args, fastRpcArgReplacer);
      } catch {
        safeStr = globalThis.__safe_stringify(args, false);
      }
      return safeStr === undefined ? "[]" : safeStr;
    };
    const makeMethod = (groupName, methodName) => (...args) => {
      let argsJson = "[]";
      if (args.length === 1) {
        const a0 = args[0];
        if (typeof a0 === "string") {
          argsJson = "[" + nativeJsonStringify(a0) + "]";
        } else if (typeof a0 === "number") {
          argsJson = Number.isFinite(a0) ? "[" + nativeString(a0) + "]" : "[null]";
        } else if (a0 === null || typeof a0 === "boolean") {
          argsJson = a0 === null ? "[null]" : (a0 ? "[true]" : "[false]");
        } else {
          argsJson = serializeRpcArgs(args);
        }
      } else if (args.length > 0) {
        argsJson = serializeRpcArgs(args);
      }
      if (
        argsJson.length > 1048576 ||
        (argsJson.length * 3 > 1048576 && globalThis.__utf8_byte_length(argsJson, 1048576) > 1048576)
      ) {
        throw new Error("RPC arguments exceed maximum allowed size (1048576 bytes)");
      }
      const promise = dispatchRef.apply(undefined, [groupName, methodName, argsJson], {
        arguments: { copy: true },
        result: { promise: true, copy: true },
      }).then((resJson) => {
        if (resJson === "") return undefined;
        const parsed = nativeJsonParse(resJson);
        if (parsed && typeof parsed === "object" && parsed.__isHostError) {
          throw new Error(parsed.message);
        }
        const revived = resJson.indexOf('"Buffer"') !== -1 ? globalThis.__revive_sandbox_buffers(parsed) : parsed;
        return globalThis.wrapResult(revived);
      });
      return globalThis.wrapPromise(promise, methodName);
    };
    const makeLazyGroup = (groupName, methodSpecs) => {
      const group = {};
      const props = {};
      for (let i = 0; i < methodSpecs.length; i++) {
        const spec = methodSpecs[i];
        const methodName = typeof spec === "string" ? spec : spec[0];
        const snake = typeof spec === "string" ? undefined : spec[1];
        let cached;
        const getFn = () => {
          if (cached === undefined) cached = makeMethod(groupName, methodName);
          return cached;
        };
        props[methodName] = { enumerable: true, configurable: false, get: getFn };
        if (snake !== undefined) props[snake] = { enumerable: false, configurable: false, get: getFn };
      }
      nativeDefineProperties(group, props);
      return Object.freeze(group);
    };

    const rawMysql = {};
    const mysqlProps = {};
    const groupAliases = manifest.groupAliases || {};
    const groupNames = nativeObjectKeys(manifest.groups);
    for (let i = 0; i < groupNames.length; i++) {
      const groupName = groupNames[i];
      let cachedGroup;
      const getGroup = () => {
        if (cachedGroup === undefined) cachedGroup = makeLazyGroup(groupName, manifest.groups[groupName]);
        return cachedGroup;
      };
      mysqlProps[groupName] = { enumerable: true, configurable: false, get: getGroup };
      const groupAlias = groupAliases[groupName];
      if (groupAlias !== undefined) mysqlProps[groupAlias] = { enumerable: false, configurable: false, get: getGroup };
    }
    if (manifest.hasSysAlias && mysqlProps.sysschema) {
      mysqlProps.sys = { enumerable: true, configurable: false, get: mysqlProps.sysschema.get };
    }
    for (let i = 0; i < manifest.topLevel.length; i++) {
      const spec = manifest.topLevel[i];
      const topName = typeof spec === "string" ? spec : spec[0];
      const snake = typeof spec === "string" ? undefined : spec[1];
      let cachedFn;
      const getTopFn = () => {
        if (cachedFn === undefined) cachedFn = makeMethod("", topName);
        return cachedFn;
      };
      mysqlProps[topName] = { enumerable: true, configurable: false, get: getTopFn };
      if (snake !== undefined) mysqlProps[snake] = { enumerable: false, configurable: false, get: getTopFn };
    }
    nativeDefineProperties(rawMysql, mysqlProps);
    const frozenMysql = Object.freeze(rawMysql);
    nativeDefineProperty(globalThis, "mysql", {
      value: frozenMysql,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    delete globalThis.__bindMysqlManifest;
    // [INVARIANT]: Wipe dangerous V8 intrinsics on globalThis post-bind; wrapResult/wrapPromise retain captured NativeProxy.
    const wipeIntrinsics = ["Proxy", "SharedArrayBuffer", "WebAssembly", "Atomics", "WeakRef", "FinalizationRegistry"];
    for (let i = 0; i < wipeIntrinsics.length; i++) {
      const k = wipeIntrinsics[i];
      try {
        nativeDefineProperty(globalThis, k, { value: undefined, writable: false, configurable: false });
      } catch {
        globalThis[k] = undefined;
      }
    }
  };
`;
