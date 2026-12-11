/**
 * Deep C0/C1/ANSI Control Character Sanitizer
 *
 * Extracted from log-sanitizer.ts to keep files under the 500-line ceiling.
 */

import { isRecord } from "./type-guards.js";

const ESC_CHAR = String.fromCharCode(0x1b);
const ANSI_ESCAPE_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const STRIP_CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "g",
);

function hasControlCharsOrLineSep(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (
      (code < 0x20 && code !== 0x09) ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

function stripControlString(value: string): string {
  if (!hasControlCharsOrLineSep(value)) return value;
  const noAnsi = value.includes(ESC_CHAR) ? value.replace(ANSI_ESCAPE_RE, "") : value;
  return noAnsi.replace(STRIP_CONTROL_RE, "").replace(/[\u2028\u2029]/g, "\n");
}

const MAX_SANITIZE_NODES = 10_000;

interface SanitizeTracker {
  seen: WeakSet<object>;
  nodes: number;
}

function setCleanProp(
  out: Record<string, unknown>,
  key: string,
  val: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(out, key, {
      value: val,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = val;
  }
}

function stripControlArray(
  value: unknown[],
  depth: number,
  tracker: SanitizeTracker,
): unknown[] {
  tracker.seen.add(value);
  try {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const item: unknown = value[i];
      const cleanItem = stripControlCharsDeep(item, depth + 1, tracker);
      if (out !== null) {
        out[i] = cleanItem;
      } else if (cleanItem !== item) {
        out = value.slice();
        out[i] = cleanItem;
      }
    }
    return out ?? value;
  } finally {
    tracker.seen.delete(value);
  }
}

function copyPrefixProps(
  src: Record<string, unknown>,
  stopKey: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const prevKey in src) {
    if (prevKey === stopKey) break;
    if (Object.hasOwn(src, prevKey)) setCleanProp(out, prevKey, src[prevKey]);
  }
  return out;
}

function stripControlObject(
  value: Record<string, unknown>,
  depth: number,
  tracker: SanitizeTracker,
): Record<string, unknown> {
  tracker.seen.add(value);
  try {
    let out: Record<string, unknown> | null = null;
    for (const k in value) {
      if (!Object.hasOwn(value, k)) continue;
      const v = value[k];
      const cleanKey = hasControlCharsOrLineSep(k)
        ? k
            .replace(ANSI_ESCAPE_RE, "")
            .replace(STRIP_CONTROL_RE, "")
            .replace(/[\u2028\u2029]/g, " ")
        : k;
      const cleanVal = stripControlCharsDeep(v, depth + 1, tracker);
      if (out === null) {
        if (cleanKey === k && cleanVal === v) continue;
        out = copyPrefixProps(value, k);
      }
      setCleanProp(out, cleanKey, cleanVal);
    }
    return out ?? value;
  } finally {
    tracker.seen.delete(value);
  }
}

const sanitizedPayloadCache = new WeakSet();

/**
 * Mark a freshly constructed response payload as already sanitized so downstream
 * MCP formatting can skip duplicate full-payload walks.
 */
export function markPayloadSanitized(payload: object): void {
  sanitizedPayloadCache.add(payload);
}

/**
 * Check whether a response payload was already sanitized in the current call path.
 */
export function isPayloadSanitized(payload: object): boolean {
  return sanitizedPayloadCache.has(payload);
}

/**
 * Recursively strip ANSI escapes and C0/C1 control characters from nested payloads.
 * Leaf strings are sanitized at any depth; containers past depth 12 or node cap are truncated.
 */
export function stripControlCharsDeep(
  value: unknown,
  depth = 0,
  tracker: SanitizeTracker = { seen: new WeakSet(), nodes: 0 },
): unknown {
  if (typeof value === "string") {
    return stripControlString(value);
  }
  if (depth > 12) {
    return value !== null && typeof value === "object" ? "[MAX_DEPTH]" : value;
  }
  if (value !== null && typeof value === "object") {
    if (tracker.seen.has(value)) return "[Circular]";
    if (tracker.nodes >= MAX_SANITIZE_NODES) return "[Truncated]";
    tracker.nodes++;
  }
  if (Array.isArray(value)) {
    return stripControlArray(value, depth, tracker);
  }
  if (
    Buffer.isBuffer(value) ||
    ArrayBuffer.isView(value) ||
    value instanceof Date ||
    value instanceof RegExp
  ) {
    return value;
  }
  if (!isRecord(value)) return value;
  return stripControlObject(value, depth, tracker);
}
