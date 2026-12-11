/**
 * mysql-mcp - Code Mode Result Sanitization (CoW + Byte Size Estimation)
 */

import { redactInlineSecrets as redactInlineSecretsImported, sanitizeLogText } from "../utils/log-sanitizer.js";
import { isRecord as isRecordImported } from "../utils/type-guards.js";

const localRedactInlineSecrets = redactInlineSecretsImported;
const localIsRecord = isRecordImported;

const RESULT_SENSITIVE_KEY_PATTERN =
  /password|passwd|pwd|authentication_string|secret|token|authorization|apikey|api[_-]key|accesstoken|access[_-]?token|access[_-]?key|accesskey|refreshtoken|refresh[_-]?token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private[_-]key|privatekey|signing[_-]?key|signingkey|master[_-]?key|masterkey|dsn|connectionstring|connection_string|ssl[_-]key|sslkey|passphrase/i;
const SAFE_RESULT_TOKEN_KEYS = new Set([
  "tokenEstimate",
  "token_estimate",
  "tokens",
  "tokenizer",
]);

const CIRCULAR_ERR = new Error("Circular reference");

export interface ByteBudget {
  bytes: number;
  maxBytes: number;
}

function estimateJsonStringBytes(str: string): number {
  let bytes = 2;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code >= 32 && code < 0x80 && code !== 34 && code !== 92) {
      bytes += 1;
    } else if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 12 ||
      code === 10 ||
      code === 13 ||
      code === 9
    ) {
      bytes += 2;
    } else if (code < 32) {
      bytes += 6;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function sanitizeLeafOrScalar(
  v: unknown,
  computeBytes = true,
): { value: unknown; bytes: number; omit: boolean } | null {
  if (v === null) return { value: null, bytes: 4, omit: false };
  if (v === undefined || typeof v === "function" || typeof v === "symbol") {
    return { value: undefined, bytes: 0, omit: true };
  }
  if (typeof v === "boolean") return { value: v, bytes: v ? 4 : 5, omit: false };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return { value: null, bytes: 4, omit: false };
    return { value: v, bytes: computeBytes ? String(v).length : 0, omit: false };
  }
  if (typeof v === "bigint") {
    const str = v.toString();
    return { value: str, bytes: computeBytes ? str.length + 2 : 0, omit: false };
  }
  if (typeof v === "string") {
    const safe = localRedactInlineSecrets(v);
    return {
      value: safe,
      bytes: computeBytes ? estimateJsonStringBytes(safe) : 0,
      omit: false,
    };
  }
  return null;
}

const MAX_SANITIZE_DEPTH = 64;

function sanitizeArrayCow(
  arr: unknown[],
  ancestors: Set<object>,
  budget?: ByteBudget,
  fromParsedJson = false,
  depth = 0,
): { value: unknown[]; bytes: number } {
  if (!fromParsedJson) ancestors.add(arr);
  let cloned: unknown[] | null = null;
  let bytes = 2;
  if (budget) budget.bytes += 2;
  try {
    for (let i = 0; i < arr.length; i++) {
      if (budget && budget.bytes > budget.maxBytes) {
        return { value: cloned ?? arr, bytes };
      }
      const sepBytes = i > 0 ? 1 : 0;
      bytes += sepBytes;
      if (budget) budget.bytes += sepBytes;
      const item: unknown = arr[i];
      if (item === null || typeof item === "boolean") {
        const b = item === null ? 4 : item ? 4 : 5;
        bytes += b;
        if (budget) budget.bytes += b;
        continue;
      }
      if (typeof item === "number") {
        const finite = Number.isFinite(item);
        const b = finite ? (budget !== undefined ? String(item).length : 0) : 4;
        bytes += b;
        if (budget) budget.bytes += b;
        if (!finite) {
          cloned ??= arr.slice();
          cloned[i] = null;
        }
        continue;
      }
      if (typeof item === "string") {
        const safe = localRedactInlineSecrets(item);
        const b = budget !== undefined ? estimateJsonStringBytes(safe) : 0;
        bytes += b;
        if (budget) budget.bytes += b;
        if (safe !== item) {
          cloned ??= arr.slice();
          cloned[i] = safe;
        }
        continue;
      }
      const next = sanitizeValueCow(item, ancestors, budget, fromParsedJson, depth + 1);
      const itemBytes = next.omit ? 4 : next.bytes;
      bytes += itemBytes;
      if (budget && next.omit) budget.bytes += 4;
      const outVal = next.omit ? null : next.value;
      if (outVal !== item) {
        cloned ??= arr.slice();
        cloned[i] = outVal;
      }
    }
    return { value: cloned ?? arr, bytes };
  } finally {
    if (!fromParsedJson) ancestors.delete(arr);
  }
}

export function sanitizeValueCow(
  val: unknown,
  ancestors: Set<object>,
  budget?: ByteBudget,
  fromParsedJson = false,
  depth = 0,
): { value: unknown; bytes: number; omit: boolean } {
  if (depth > MAX_SANITIZE_DEPTH) {
    if (budget) budget.bytes += 12;
    return { value: "[MaxDepth]", bytes: 12, omit: false };
  }
  const leaf = sanitizeLeafOrScalar(val, budget !== undefined);
  if (leaf !== null) {
    if (budget && !leaf.omit) budget.bytes += leaf.bytes;
    return leaf;
  }
  if (typeof val !== "object" || val === null) {
    return { value: undefined, bytes: 0, omit: true };
  }
  if (!fromParsedJson) {
    if (val instanceof Error) {
      const errObj = {
        name: sanitizeLogText(val.name),
        message: sanitizeLogText(val.message),
      };
      const errBytes =
        budget !== undefined
          ? 19 + estimateJsonStringBytes(errObj.name) + estimateJsonStringBytes(errObj.message)
          : 0;
      if (budget) budget.bytes += errBytes;
      return { value: errObj, bytes: errBytes, omit: false };
    }
    if (ancestors.has(val)) throw CIRCULAR_ERR;

    const toJsonFn: unknown = "toJSON" in val ? Reflect.get(val, "toJSON") : undefined;
    if (typeof toJsonFn === "function") {
      ancestors.add(val);
      try {
        const jsonVal: unknown = Reflect.apply(toJsonFn, val, []);
        return sanitizeValueCow(jsonVal, ancestors, budget, false, depth + 1);
      } finally {
        ancestors.delete(val);
      }
    }
  }
  if (Array.isArray(val)) {
    const arrRes = sanitizeArrayCow(val, ancestors, budget, fromParsedJson, depth);
    return { value: arrRes.value, bytes: arrRes.bytes, omit: false };
  }

  if (!fromParsedJson) ancestors.add(val);
  if (!localIsRecord(val)) {
    if (!fromParsedJson) ancestors.delete(val);
    if (budget) budget.bytes += 2;
    return { value: val, bytes: 2, omit: false };
  }
  return sanitizeRecordCow(val, ancestors, budget, fromParsedJson, depth);
}

const MAX_KEY_META_CACHE = 2000;
const keyMetaCache = new Map<string, { keyBytes: number; isSensitiveKey: boolean }>();

function getKeySanitizeMeta(key: string): { keyBytes: number; isSensitiveKey: boolean } {
  const cached = keyMetaCache.get(key);
  if (cached !== undefined) {
    if (keyMetaCache.size > MAX_KEY_META_CACHE / 2) {
      keyMetaCache.delete(key);
      keyMetaCache.set(key, cached);
    }
    return cached;
  }
  const meta = {
    keyBytes: estimateJsonStringBytes(key) + 1,
    isSensitiveKey:
      key !== "" &&
      !SAFE_RESULT_TOKEN_KEYS.has(key) &&
      RESULT_SENSITIVE_KEY_PATTERN.test(key),
  };
  if (keyMetaCache.size >= MAX_KEY_META_CACHE) {
    const oldest = keyMetaCache.keys().next().value;
    if (oldest !== undefined) keyMetaCache.delete(oldest);
  }
  keyMetaCache.set(key, meta);
  return meta;
}

function setSafeOwnProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  target[key] = value;
}

function sanitizeRecordCow(
  val: Record<string, unknown>,
  ancestors: Set<object>,
  budget?: ByteBudget,
  fromParsedJson = false,
  depth = 0,
): { value: unknown; bytes: number; omit: boolean } {
  let cloned: Record<string, unknown> | null = null;
  let bytes = 2;
  if (budget) budget.bytes += 2;
  let first = true;
  try {
    for (const key in val) {
      if (!Object.hasOwn(val, key)) continue;
      if (budget && budget.bytes > budget.maxBytes) {
        return { value: cloned ?? val, bytes, omit: false };
      }
      const orig = val[key];
      if (orig === undefined) {
        continue;
      }
      const { keyBytes, isSensitiveKey } = getKeySanitizeMeta(key);
      const isSensitive = isSensitiveKey && orig !== null;
      const sepBytes = first ? 0 : 1;
      if (isSensitive) {
        first = false;
        bytes += sepBytes + keyBytes + 12;
        if (budget) budget.bytes += sepBytes + keyBytes + 12;
        cloned ??= { ...val };
        setSafeOwnProp(cloned, key, "[REDACTED]");
        continue;
      }
      if (typeof orig === "function" || typeof orig === "symbol") continue;
      if (orig === null || typeof orig === "boolean") {
        const b = orig === null ? 4 : orig ? 4 : 5;
        first = false;
        bytes += sepBytes + keyBytes + b;
        if (budget) budget.bytes += sepBytes + keyBytes + b;
        continue;
      }
      if (typeof orig === "number") {
        first = false;
        const finite = Number.isFinite(orig);
        const b = !finite ? 4 : budget === undefined ? 0 : (orig | 0) === orig && orig >= 0 && orig < 10000 ? (orig < 10 ? 1 : orig < 100 ? 2 : orig < 1000 ? 3 : 4) : String(orig).length;
        bytes += sepBytes + keyBytes + b;
        if (budget) budget.bytes += sepBytes + keyBytes + b;
        if (!finite) { cloned ??= { ...val }; setSafeOwnProp(cloned, key, null); }
        continue;
      }
      if (typeof orig === "string") {
        const safe = localRedactInlineSecrets(orig);
        const b = budget !== undefined ? estimateJsonStringBytes(safe) : 0;
        first = false;
        bytes += sepBytes + keyBytes + b;
        if (budget) budget.bytes += sepBytes + keyBytes + b;
        if (safe !== orig) { cloned ??= { ...val }; setSafeOwnProp(cloned, key, safe); }
        continue;
      }
      if (budget) budget.bytes += sepBytes + keyBytes;
      const res = sanitizeValueCow(orig, ancestors, budget, fromParsedJson, depth + 1);
      if (res.omit) {
        if (budget) budget.bytes -= sepBytes + keyBytes;
        continue;
      }
      first = false;
      bytes += sepBytes + keyBytes + res.bytes;
      if (res.value !== orig) {
        cloned ??= { ...val };
        setSafeOwnProp(cloned, key, res.value);
      }
    }
    return { value: cloned ?? val, bytes, omit: false };
  } finally {
    if (!fromParsedJson) ancestors.delete(val);
  }
}

interface PreviewBuilder {
  parts: string[];
  length: number;
  limit: number;
}

function pushPreviewChunk(state: PreviewBuilder, chunk: string): void {
  if (state.length >= state.limit) return;
  const remaining = state.limit - state.length;
  const slice = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
  state.parts.push(slice);
  state.length += slice.length;
}

function appendPreviewValue(val: unknown, state: PreviewBuilder, ancestors: Set<object>): void {
  if (state.length >= state.limit) return;
  if (val === null) { pushPreviewChunk(state, "null"); return; }
  if (typeof val === "boolean") { pushPreviewChunk(state, val ? "true" : "false"); return; }
  if (typeof val === "number") { pushPreviewChunk(state, Number.isFinite(val) ? String(val) : "null"); return; }
  if (typeof val === "bigint") { pushPreviewChunk(state, JSON.stringify(val.toString())); return; }
  if (typeof val === "string") {
    const truncated = val.length > state.limit ? val.slice(0, state.limit) : val;
    pushPreviewChunk(state, JSON.stringify(truncated));
    return;
  }
  if (typeof val !== "object" || ancestors.has(val)) return;
  ancestors.add(val);
  try {
    if (Array.isArray(val)) {
      pushPreviewChunk(state, "[");
      for (let i = 0; i < val.length && state.length < state.limit; i++) {
        if (i > 0) pushPreviewChunk(state, ",");
        const item: unknown = val[i];
        if (item === undefined || typeof item === "function" || typeof item === "symbol") {
          pushPreviewChunk(state, "null");
        } else {
          appendPreviewValue(item, state, ancestors);
        }
      }
      pushPreviewChunk(state, "]");
      return;
    }
    if (!localIsRecord(val)) { pushPreviewChunk(state, "{}"); return; }
    pushPreviewChunk(state, "{");
    let first = true;
    for (const k in val) {
      if (!Object.hasOwn(val, k)) continue;
      if (state.length >= state.limit) break;
      const v = val[k];
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      if (!first) pushPreviewChunk(state, ",");
      first = false;
      pushPreviewChunk(state, JSON.stringify(k) + ":");
      if (k !== "" && !SAFE_RESULT_TOKEN_KEYS.has(k) && RESULT_SENSITIVE_KEY_PATTERN.test(k) && v !== null) {
        pushPreviewChunk(state, '"[REDACTED]"');
      } else {
        appendPreviewValue(v, state, ancestors);
      }
    }
    pushPreviewChunk(state, "}");
  } finally {
    ancestors.delete(val);
  }
}

function buildBoundedJsonPreview(val: unknown, maxChars: number): string {
  const state: PreviewBuilder = { parts: [], length: 0, limit: maxChars };
  appendPreviewValue(val, state, new Set());
  return localRedactInlineSecrets(state.parts.join("").slice(0, maxChars));
}

function makeTruncatedResult(
  result: unknown,
  originalSize: number,
  maxResultSize: number,
): { value: unknown; byteLength: number } {
  const truncated = {
    _truncated: true,
    _originalSize: originalSize,
    _maxSize: maxResultSize,
    preview: buildBoundedJsonPreview(result, 1000) + "...",
  };
  return {
    value: truncated,
    byteLength: Buffer.byteLength(JSON.stringify(truncated), "utf8"),
  };
}

const EMPTY_ANCESTORS_SET = new Set<object>();
const TRUNCATION_ENVELOPE_KEYS = new Set([
  "_truncated",
  "_originalSize",
  "_maxSize",
  "preview",
]);

export function sanitizeResultWithBytes(
  result: unknown,
  maxResultSize: number,
  fromParsedJson = false,
  knownByteLength?: number,
): { value: unknown; byteLength: number } {
  try {
    if (
      localIsRecord(result) &&
      result["_truncated"] === true &&
      typeof result["_originalSize"] === "number" &&
      Object.keys(result).every((k) => TRUNCATION_ENVELOPE_KEYS.has(k))
    ) {
      const maxPreviewLen = Math.max(0, Math.min(1000, maxResultSize));
      const sanitizedPreview =
        typeof result["preview"] === "string"
          ? sanitizeLogText(result["preview"]).slice(0, maxPreviewLen)
          : "";
      const envelope = {
        _truncated: true,
        _originalSize: result["_originalSize"],
        _maxSize:
          typeof result["_maxSize"] === "number" ? result["_maxSize"] : maxResultSize,
        preview: sanitizedPreview,
      };
      return {
        value: envelope,
        byteLength: Buffer.byteLength(JSON.stringify(envelope), "utf8"),
      };
    }
    const ancestors = fromParsedJson ? EMPTY_ANCESTORS_SET : new Set<object>();
    if (knownByteLength !== undefined) {
      if (knownByteLength > maxResultSize) {
        return makeTruncatedResult(result, knownByteLength, maxResultSize);
      }
      const sanitized = sanitizeValueCow(result, ancestors, undefined, fromParsedJson);
      if (sanitized.omit) {
        return { value: result, byteLength: 4 };
      }
      if (sanitized.value === result) {
        return { value: result, byteLength: knownByteLength };
      }
      const serialized = JSON.stringify(sanitized.value);
      const actualBytes = serialized === undefined ? 4 : Buffer.byteLength(serialized, "utf8");
      if (actualBytes > maxResultSize) {
        return makeTruncatedResult(sanitized.value, actualBytes, maxResultSize);
      }
      return { value: sanitized.value, byteLength: actualBytes };
    }
    const budget: ByteBudget = { bytes: 0, maxBytes: maxResultSize };
    const sanitized = sanitizeValueCow(result, ancestors, budget, fromParsedJson);
    if (sanitized.omit) {
      return { value: result, byteLength: 4 };
    }
    if (budget.bytes > maxResultSize) {
      return makeTruncatedResult(result, budget.bytes, maxResultSize);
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
