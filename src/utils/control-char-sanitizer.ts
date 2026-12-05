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
  if (!value.includes(ESC_CHAR) && !hasControlCharsOrLineSep(value)) return value;
  const noAnsi = value.includes(ESC_CHAR) ? value.replace(ANSI_ESCAPE_RE, "") : value;
  return noAnsi.replace(STRIP_CONTROL_RE, "").replace(/[\u2028\u2029]/g, "\n");
}

/**
 * Recursively strip ANSI escapes and C0/C1 control characters from nested payloads.
 * Leaf strings are sanitized at any depth; containers past depth 12 are truncated.
 */
export function stripControlCharsDeep(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return stripControlString(value);
  }
  if (depth > 12) {
    return value !== null && typeof value === "object" ? "[MAX_DEPTH]" : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripControlCharsDeep(item, depth + 1));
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
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const cleanKey =
      typeof k === "string" && (k.includes(ESC_CHAR) || hasControlCharsOrLineSep(k))
        ? k
            .replace(ANSI_ESCAPE_RE, "")
            .replace(STRIP_CONTROL_RE, "")
            .replace(/[\u2028\u2029]/g, " ")
        : k;
    const cleanVal = stripControlCharsDeep(v, depth + 1);
    if (cleanKey === "__proto__") {
      Object.defineProperty(out, cleanKey, {
        value: cleanVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[cleanKey] = cleanVal;
    }
  }
  return out;
}
