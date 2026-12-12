/**
 * mysql-mcp - Token Estimation Utility
 */

import { isRecord as isRecordImported } from "./type-guards.js";

const isRecord = isRecordImported;

export type ContentType = "json" | "sql" | "text";

// eslint-disable-next-line no-control-regex -- intentional ASCII [\x00-\x7F] fast-path check before Buffer.byteLength
const NON_ASCII_RE = /[^\x00-\x7F]/;

function utf8ByteLength(str: string): number {
  return NON_ASCII_RE.test(str) ? Buffer.byteLength(str, "utf8") : str.length;
}

function numberByteLength(n: number): number {
  if (!Number.isFinite(n)) return 4; // "null"
  if (Number.isInteger(n)) {
    if (n === 0) return 1;
    let len = n < 0 ? 1 : 0;
    let v = n < 0 ? -n : n;
    while (v >= 10) {
      v = Math.trunc(v / 10);
      len += 1;
    }
    return len + 1;
  }
  return String(n).length;
}

/**
 * Estimates the number of tokens in a given string based on its content type.
 * Replaces the naive Math.ceil(length / 4) heuristic which significantly
 * underestimates JSON and SQL payloads.
 *
 * @param text The string content to estimate tokens for
 * @param contentType The type of content (json, sql, or text)
 * @returns An estimated token count
 */
export function estimateTokens(
  text: string,
  contentType: ContentType = "text",
): number {
  const bytes = utf8ByteLength(text);
  switch (contentType) {
    case "json":
      // JSON has ~3 bytes/token due to structure characters ({, }, ", :)
      return Math.ceil(bytes / 3);
    case "sql":
      // SQL keywords compress well
      return Math.ceil(bytes / 3.5);
    case "text":
    default:
      // English prose default
      return Math.ceil(bytes / 4);
  }
}

const MAX_ESTIMATE_NODES = 2000;

/**
 * Fast, allocation-free byte estimation for objects to avoid JSON.stringify overhead.
 * Cap depth and visited nodes to prevent blowup on deep or cyclic structures.
 *
 * @param obj The object to estimate
 * @param depth Current recursion depth
 * @param state Cycle & node-budget tracker
 * @returns Estimated byte length if stringified
 */
export function estimateObjectBytes(
  obj: unknown,
  depth = 0,
  state?: { seen: WeakSet<object>; nodes: number },
): number {
  if (depth > 10) return 0; // Cap depth
  if (obj === null || obj === undefined) return 4; // "null"

  if (typeof obj === "string") {
    return utf8ByteLength(obj) + 2; // +2 for quotes
  }

  if (typeof obj === "number") {
    return numberByteLength(obj);
  }

  if (typeof obj === "boolean") {
    return obj ? 4 : 5;
  }

  if (typeof obj === "object") {
    if (ArrayBuffer.isView(obj)) {
      return obj.byteLength;
    }
    if (obj instanceof Date) {
      return 26;
    }

    let tracker = state;
    if (tracker) {
      if (tracker.nodes >= MAX_ESTIMATE_NODES || tracker.seen.has(obj)) {
        return 0;
      }
      tracker.seen.add(obj);
      tracker.nodes++;
    } else {
      tracker = { seen: new WeakSet(), nodes: 1 };
      tracker.seen.add(obj);
    }

    if (Array.isArray(obj)) {
      if (obj.length === 0) return 2; // "[]"

      // Fast path for large arrays (like rows) to avoid massive CPU cycles
      if (obj.length > 50) {
        let sampleBytes = 0;
        for (let i = 0; i < 5; i++) {
          sampleBytes += estimateObjectBytes(obj[i], depth + 1, tracker);
        }
        return 2 + (sampleBytes / 5) * obj.length + (obj.length - 1); // + commas
      }

      let bytes = 2; // [ and ]
      for (const item of obj) {
        if (tracker.nodes >= MAX_ESTIMATE_NODES) break;
        bytes += estimateObjectBytes(item, depth + 1, tracker);
      }
      return bytes + obj.length - 1; // commas
    }

    if (isRecord(obj)) {
      let bytes = 2; // { and }
      let keyCount = 0;
      for (const key in obj) {
        if (tracker.nodes >= MAX_ESTIMATE_NODES) break;
        if (Object.hasOwn(obj, key)) {
          bytes += utf8ByteLength(key) + 3; // "key":
          const child: unknown = obj[key];
          bytes += estimateObjectBytes(child, depth + 1, tracker);
          keyCount++;
        }
      }
      return bytes + (keyCount > 0 ? keyCount - 1 : 0); // commas
    }
    return 2;
  }

  return 0;
}

/**
 * Fast token estimation for an object without full serialization.
 */
export function estimateObjectTokens(obj: unknown): number {
  const bytes = estimateObjectBytes(obj);
  return Math.ceil(bytes / 3); // JSON has ~3 bytes/token
}
