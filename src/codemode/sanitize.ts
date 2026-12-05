/**
 * mysql-mcp - Code Mode Result Sanitization (CoW + Byte Size Estimation)
 */

import { redactInlineSecrets, sanitizeLogText } from "../utils/log-sanitizer.js";
import { isRecord } from "../utils/type-guards.js";

const RESULT_SENSITIVE_KEY_PATTERN =
  /password|passwd|pwd|secret|token|authorization|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private_key|dsn|connectionstring|connection_string|ssl_key|passphrase/i;
const SAFE_RESULT_TOKEN_KEYS = new Set([
  "tokenEstimate",
  "token_estimate",
  "tokens",
  "tokenizer",
]);

const CIRCULAR_ERR = new Error("Circular reference");

function jsonCharByteLength(str: string, idx: number): { bytes: number; advance: number } {
  const code = str.charCodeAt(idx);
  if (
    code === 34 ||
    code === 92 ||
    code === 8 ||
    code === 12 ||
    code === 10 ||
    code === 13 ||
    code === 9
  ) {
    return { bytes: 2, advance: 1 };
  }
  if (code < 32) return { bytes: 6, advance: 1 };
  if (code < 0x80) return { bytes: 1, advance: 1 };
  if (code < 0x800) return { bytes: 2, advance: 1 };
  if (code >= 0xd800 && code <= 0xdbff && idx + 1 < str.length) {
    const next = str.charCodeAt(idx + 1);
    if (next >= 0xdc00 && next <= 0xdfff) {
      return { bytes: 4, advance: 2 };
    }
  }
  return { bytes: 3, advance: 1 };
}

function estimateJsonStringBytes(str: string): number {
  let bytes = 2;
  for (let i = 0; i < str.length; ) {
    const step = jsonCharByteLength(str, i);
    bytes += step.bytes;
    i += step.advance;
  }
  return bytes;
}

function sanitizeLeafOrScalar(
  v: unknown,
): { value: unknown; bytes: number; omit: boolean } | null {
  if (v === null) return { value: null, bytes: 4, omit: false };
  if (v === undefined || typeof v === "function" || typeof v === "symbol") {
    return { value: undefined, bytes: 0, omit: true };
  }
  if (typeof v === "boolean") return { value: v, bytes: v ? 4 : 5, omit: false };
  if (typeof v === "number") {
    return Number.isFinite(v)
      ? { value: v, bytes: String(v).length, omit: false }
      : { value: null, bytes: 4, omit: false };
  }
  if (typeof v === "bigint") {
    const str = v.toString();
    return { value: str, bytes: str.length + 2, omit: false };
  }
  if (typeof v === "string") {
    const safe = redactInlineSecrets(v);
    return { value: safe, bytes: estimateJsonStringBytes(safe), omit: false };
  }
  return null;
}

function sanitizeArrayCow(
  arr: unknown[],
  ancestors: Set<object>,
): { value: unknown[]; bytes: number } {
  ancestors.add(arr);
  let cloned: unknown[] | null = null;
  let bytes = 2;
  try {
    for (let i = 0; i < arr.length; i++) {
      if (i > 0) bytes += 1;
      const item: unknown = arr[i];
      const next = sanitizeValueCow(item, ancestors);
      const outVal = next.omit ? null : next.value;
      bytes += next.omit ? 4 : next.bytes;
      if (outVal !== item) {
        cloned ??= arr.slice();
        cloned[i] = outVal;
      }
    }
    return { value: cloned ?? arr, bytes };
  } finally {
    ancestors.delete(arr);
  }
}

export function sanitizeValueCow(
  val: unknown,
  ancestors: Set<object>,
): { value: unknown; bytes: number; omit: boolean } {
  const leaf = sanitizeLeafOrScalar(val);
  if (leaf !== null) return leaf;
  if (typeof val !== "object" || val === null) {
    return { value: undefined, bytes: 0, omit: true };
  }
  if (val instanceof Error) {
    const errObj = {
      name: sanitizeLogText(val.name),
      message: sanitizeLogText(val.message),
    };
    return {
      value: errObj,
      bytes: 19 + estimateJsonStringBytes(errObj.name) + estimateJsonStringBytes(errObj.message),
      omit: false,
    };
  }
  if (ancestors.has(val)) throw CIRCULAR_ERR;

  const toJsonFn: unknown = Reflect.get(val, "toJSON");
  if (typeof toJsonFn === "function") {
    ancestors.add(val);
    try {
      const jsonVal: unknown = Reflect.apply(toJsonFn, val, []);
      return sanitizeValueCow(jsonVal, ancestors);
    } finally {
      ancestors.delete(val);
    }
  }
  if (Array.isArray(val)) {
    const arrRes = sanitizeArrayCow(val, ancestors);
    return { value: arrRes.value, bytes: arrRes.bytes, omit: false };
  }

  ancestors.add(val);
  if (!isRecord(val)) {
    ancestors.delete(val);
    return { value: val, bytes: 2, omit: false };
  }
  let cloned: Record<string, unknown> | null = null;
  let bytes = 2;
  let first = true;
  try {
    for (const key of Object.keys(val)) {
      const orig = val[key];
      let nextVal: unknown;
      let valBytes: number;
      if (
        key !== "" &&
        !SAFE_RESULT_TOKEN_KEYS.has(key) &&
        RESULT_SENSITIVE_KEY_PATTERN.test(key) &&
        orig !== undefined &&
        orig !== null
      ) {
        nextVal = "[REDACTED]";
        valBytes = 12;
      } else {
        const res = sanitizeValueCow(orig, ancestors);
        if (res.omit) continue;
        nextVal = res.value;
        valBytes = res.bytes;
      }
      if (!first) bytes += 1;
      first = false;
      bytes += estimateJsonStringBytes(key) + 1 + valBytes;
      if (nextVal !== orig) {
        cloned ??= { ...val };
        cloned[key] = nextVal;
      }
    }
    return { value: cloned ?? val, bytes, omit: false };
  } finally {
    ancestors.delete(val);
  }
}

export function sanitizeResultWithBytes(
  result: unknown,
  maxResultSize: number,
): { value: unknown; byteLength: number } {
  try {
    const sanitized = sanitizeValueCow(result, new Set());
    if (sanitized.omit) {
      return { value: result, byteLength: 4 };
    }
    if (sanitized.bytes > maxResultSize) {
      const serialized = JSON.stringify(sanitized.value) ?? "";
      const truncated = {
        _truncated: true,
        _originalSize: sanitized.bytes,
        _maxSize: maxResultSize,
        preview: redactInlineSecrets(serialized.substring(0, 1000)) + "...",
      };
      return {
        value: truncated,
        byteLength: Buffer.byteLength(JSON.stringify(truncated), "utf8"),
      };
    }
    return { value: sanitized.value, byteLength: sanitized.bytes };
  } catch {
    const errObj = {
      _error: "Result could not be serialized",
      _type: typeof result,
    };
    return {
      value: errObj,
      byteLength: Buffer.byteLength(JSON.stringify(errObj), "utf8"),
    };
  }
}
