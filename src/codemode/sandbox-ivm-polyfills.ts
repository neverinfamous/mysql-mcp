/**
 * mysql-mcp - V8 Isolate Polyfill Templates
 *
 * Extracted from `sandbox-ivm-bootstrap.ts` to keep modules well below 450 lines.
 * Pure JS polyfills (`btoa`, `atob`, `TextEncoder`, `TextDecoder`, `Buffer`)
 * executed inside `isolated-vm` via `SANDBOX_SETUP_CLOSURE`.
 */

export const SANDBOX_POLYFILLS_JS = `
  const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const BASE64_LOOKUP = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
  }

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
      const c1 = BASE64_LOOKUP[clean.charCodeAt(i)] ?? -1;
      const c2 = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1;
      const ch3 = clean.charCodeAt(i + 2);
      const ch4 = clean.charCodeAt(i + 3);
      const c3 = ch3 === 61 ? 0 : (BASE64_LOOKUP[ch3] ?? -1);
      const c4 = ch4 === 61 ? 0 : (BASE64_LOOKUP[ch4] ?? -1);
      const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
      out += String.fromCharCode((triplet >> 16) & 0xff);
      if (ch3 !== 61) out += String.fromCharCode((triplet >> 8) & 0xff);
      if (ch4 !== 61) out += String.fromCharCode(triplet & 0xff);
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

  const HEX_LUT = Array.from({ length: 256 }, (_, idx) => idx.toString(16).padStart(2, "0"));

  let sharedTextEncoder;
  let sharedTextDecoder;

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
        let hex = "";
        for (let i = 0; i < this.length; i++) {
          hex += HEX_LUT[this[i]];
        }
        return hex;
      }
      if (encoding === "base64") {
        let bin = "";
        for (let i = 0; i < this.length; i++) {
          bin += String.fromCharCode(this[i]);
        }
        return globalThis.btoa(bin);
      }
      sharedTextDecoder ??= new globalThis.TextDecoder();
      return sharedTextDecoder.decode(this);
    }
  };
`;

export const SANDBOX_MANIFEST_BINDER_JS = `
  globalThis.__bindMysqlManifest = function(dispatchRef, manifestJson) {
    const manifest = nativeJsonParse(manifestJson);
    const SNAKE_CASE_RE = /([a-z0-9])([A-Z])/g;
    const UPPER_RE = /[A-Z]/;
    const snakeReplacer = (_, prev, ch) => prev + "_" + ch.toLowerCase();
    const toSnake = (name) => regexTest(UPPER_RE, name) ? strReplace(name, SNAKE_CASE_RE, snakeReplacer) : name;
    const makeMethod = (groupName, methodName) => (...args) => {
      let argsJson = "[]";
      if (args.length === 1 && typeof args[0] === "string") {
        argsJson = "[" + nativeJsonStringify(args[0]) + "]";
      } else if (args.length > 0) {
        const safeStr = globalThis.__safe_stringify(args, false);
        argsJson = safeStr === undefined ? "[]" : safeStr;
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
    const defineLazyAlias = (target, prop, getFn) => {
      const snake = toSnake(prop);
      if (snake !== prop && !nativeApply(nativeHasOwn, target, [snake])) {
        nativeDefineProperty(target, snake, {
          enumerable: false,
          configurable: false,
          get: getFn,
        });
      }
    };
    const makeLazyGroup = (groupName, methodNames) => {
      const group = {};
      for (let i = 0; i < methodNames.length; i++) {
        const methodName = methodNames[i];
        let cached;
        const getFn = () => {
          if (cached === undefined) {
            cached = makeMethod(groupName, methodName);
          }
          return cached;
        };
        if (!nativeApply(nativeHasOwn, group, [methodName])) {
          nativeDefineProperty(group, methodName, {
            enumerable: true,
            configurable: false,
            get: getFn,
          });
        }
        defineLazyAlias(group, methodName, getFn);
      }
      return Object.freeze(group);
    };

    const rawMysql = {};
    const groupNames = nativeObjectKeys(manifest.groups);
    for (let i = 0; i < groupNames.length; i++) {
      const groupName = groupNames[i];
      let cachedGroup;
      const getGroup = () => {
        if (cachedGroup === undefined) {
          cachedGroup = makeLazyGroup(groupName, manifest.groups[groupName]);
        }
        return cachedGroup;
      };
      if (!nativeApply(nativeHasOwn, rawMysql, [groupName])) {
        nativeDefineProperty(rawMysql, groupName, {
          enumerable: true,
          configurable: false,
          get: getGroup,
        });
      }
      defineLazyAlias(rawMysql, groupName, getGroup);
    }
    const sysSchemaDesc = nativeObjectGetOwnPropertyDescriptor(rawMysql, "sysschema");
    if (sysSchemaDesc && sysSchemaDesc.get && !nativeApply(nativeHasOwn, rawMysql, ["sys"])) {
      nativeDefineProperty(rawMysql, "sys", {
        enumerable: true,
        configurable: false,
        get: sysSchemaDesc.get,
      });
    }
    for (let i = 0; i < manifest.topLevel.length; i++) {
      const topName = manifest.topLevel[i];
      let cachedFn;
      const getTopFn = () => {
        if (cachedFn === undefined) {
          cachedFn = makeMethod("", topName);
        }
        return cachedFn;
      };
      if (!nativeApply(nativeHasOwn, rawMysql, [topName])) {
        nativeDefineProperty(rawMysql, topName, {
          enumerable: true,
          configurable: false,
          get: getTopFn,
        });
      }
      defineLazyAlias(rawMysql, topName, getTopFn);
    }
    const frozenMysql = Object.freeze(rawMysql);
    nativeDefineProperty(globalThis, "mysql", {
      value: frozenMysql,
      writable: false,
      configurable: false,
      enumerable: true,
    });
    delete globalThis.__bindMysqlManifest;
    globalThis.Proxy = undefined;
  };
`;
