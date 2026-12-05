/**
 * mysql-mcp - Log & Audit Sanitizer
 *
 * Prevents log-forging (C0/C1/ANSI/newline stripping), safely serializes
 * circular structures/BigInts/Errors, and redacts credentials/tokens.
 */

import { isRecord } from "./type-guards.js";
import { redactSqlCredentials } from "./sql-secret-redactor.js";

const SAFE_TOKEN_KEYS_RE = /^(?:token_?estimate|tokens|tokenizer)$/i;

const SENSITIVE_KEY_SUBSTRING_RE =
  /password|passwd|pwd|secret|token|authorization|api[_-]?key|access[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|auth[_-]?token|credential|issuer|audience|jwks[_-]?uri|dsn|connection[_-]?string|ssl[_-]?key|passphrase/i;

const JSON_QUOTED_SECRET_RE =
  /"([a-zA-Z0-9_.-]{1,64})"\s*:\s*(?:"((?:[^"\\]|\\.)*)(?:"|$)|(-?\d+(?:\.\d+)?))/g;

const KV_SECRET_RE =
  /(^|[\s,{;(?&])(['"]?)([a-zA-Z0-9_.-]*(?:password|passwd|pwd|secret(?:[_-]?key)?|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|master[_-]?key|ssl[_-]?key|credential|dsn|connection[_-]?string|passphrase))\2\s*([=:])\s*(?:"(?:""|\\[\s\S]|[^"\\])*(?:"|$)|'(?:''|\\[\s\S]|[^'\\])*(?:'|$)|[^\s,;'"}\r\n&]{1,10000})/gi;

const AUTH_HEADER_SECRET_RE =
  /(^|[\s,{;(?&])(['"]?)((?:[a-zA-Z0-9-]+-)?authorization)\2\s*([:=])\s*(?:"(?:""|\\[\s\S]|[^"\\])*(?:"|$)|'(?:''|\\[\s\S]|[^'\\])*(?:'|$)|([A-Za-z][A-Za-z0-9_-]{1,31})[ \t]+[^\s,;'"\r\n&][^\r\n,;}&]{0,10000}|([^\s,;'"}\r\n&]{1,10000}))/gi;

const URL_SCHEME_PREFIX_RE =
  /\b(?:mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb\+srv|mongodb|amqp|https?|ftp):\/\/$/i;

const PORT_NUM_RE = /^\d{1,5}$/;

function isUrlBoundaryChar(ch: string): boolean {
  return (
    ch === "" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === '"' ||
    ch === "'" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")" ||
    ch === "[" ||
    ch === "]" ||
    ch === "," ||
    ch === ";"
  );
}

function scanUrlPasswordSpan(
  str: string,
  passStart: number,
): { redactEnd: number } {
  let endIdx = passStart;
  let lastAt = -1;
  let firstSlash = -1;
  let firstQueryOrHash = -1;
  while (endIdx < str.length) {
    const ch = str.charAt(endIdx);
    if (isUrlBoundaryChar(ch)) break;
    if (
      ch === ":" &&
      str.startsWith("://", endIdx) &&
      URL_SCHEME_PREFIX_RE.test(str.slice(Math.max(passStart, endIdx - 12), endIdx + 3))
    ) {
      let stopPos = endIdx;
      while (stopPos > passStart && /[a-z]/i.test(str.charAt(stopPos - 1))) {
        stopPos--;
      }
      endIdx = stopPos;
      break;
    }
    if ((ch === "?" || ch === "#") && firstQueryOrHash === -1) firstQueryOrHash = endIdx;
    if (ch === "/" && firstSlash === -1 && firstQueryOrHash === -1) firstSlash = endIdx;
    if (ch === "@") lastAt = endIdx;
    endIdx++;
  }

  const firstDelim =
    firstSlash !== -1 && firstQueryOrHash !== -1
      ? Math.min(firstSlash, firstQueryOrHash)
      : firstSlash !== -1
        ? firstSlash
        : firstQueryOrHash;

  if (lastAt !== -1) {
    if (
      firstDelim !== -1 &&
      lastAt > firstDelim &&
      PORT_NUM_RE.test(str.slice(passStart, firstDelim)) &&
      ((firstSlash !== -1 &&
        firstQueryOrHash !== -1 &&
        lastAt > firstQueryOrHash) ||
        (firstSlash !== -1 && lastAt === firstSlash + 1))
    ) {
      return { redactEnd: -1 };
    }
    return { redactEnd: lastAt >= passStart ? lastAt : -1 };
  }
  if (endIdx > passStart) {
    const tokenEnd = firstDelim !== -1 ? firstDelim : endIdx;
    const cand = str.slice(passStart, tokenEnd);
    const trailingDots = cand.endsWith("...");
    const cleanCand = trailingDots ? cand.slice(0, -3) : cand;
    if (cleanCand.length > 0 && !PORT_NUM_RE.test(cleanCand)) {
      return { redactEnd: trailingDots ? tokenEnd - 3 : tokenEnd };
    }
  }
  return { redactEnd: -1 };
}

function redactUrlCredentials(str: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let searchFrom = 0;

  while (searchFrom < str.length) {
    const schemeEnd = str.indexOf("://", searchFrom);
    if (schemeEnd === -1) break;
    const afterScheme = schemeEnd + 3;
    const prefixStart = Math.max(0, schemeEnd - 16);
    if (!URL_SCHEME_PREFIX_RE.test(str.slice(prefixStart, afterScheme))) {
      searchFrom = afterScheme;
      continue;
    }

    let colonIdx = -1;
    let i = afterScheme;
    const userLimit = Math.min(str.length, afterScheme + 64);
    while (i < userLimit) {
      const ch = str.charAt(i);
      if (ch === ":") {
        colonIdx = i;
        break;
      }
      if (isUrlBoundaryChar(ch) || ch === "/" || ch === "@" || ch === "?" || ch === "#") {
        break;
      }
      i++;
    }
    if (colonIdx === -1) {
      searchFrom = afterScheme;
      continue;
    }

    const passStart = colonIdx + 1;
    const { redactEnd } = scanUrlPasswordSpan(str, passStart);
    if (redactEnd >= passStart) {
      parts.push(str.slice(cursor, passStart), "[REDACTED]");
      cursor = redactEnd;
      searchFrom = Math.max(redactEnd + 1, afterScheme);
    } else {
      searchFrom = afterScheme;
    }
  }

  if (cursor === 0) return str;
  if (cursor < str.length) parts.push(str.slice(cursor));
  return parts.join("");
}

const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;

const ESC_CHAR = String.fromCharCode(0x1b);
const ANSI_ESCAPE_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const STRIP_CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "g",
);

function createNullProtoRecord(): Record<string, unknown> {
  const map: unknown = Object.create(null);
  return isRecord(map) ? map : {};
}

function hasControlOrNewlineExceptTab(str: string): boolean {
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

const CONTROL_OR_NEWLINE_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}\u2028\u2029]`,
  "g",
);
const KV_SECRET_TEST_RE =
  /password|passwd|pwd|secret(?:[_-]?key)?|token|api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|master[_-]?key|ssl[_-]?key|credential|dsn|connection[_-]?string|passphrase/i;
const HAS_BEARER_OR_AUTH_RE = /bearer|basic|authorization/i;

const MAX_REDACT_LENGTH = 10_000;

/**
 * Redact inline credentials, bearer tokens, JSON-quoted secrets, and URL passwords from a string.
 */
export function redactInlineSecrets(input: string): string {
  if (input.length === 0) return input;
  if (input.length > MAX_REDACT_LENGTH) {
    return (
      redactInlineSecrets(input.slice(0, MAX_REDACT_LENGTH)) + "...[TRUNCATED]"
    );
  }

  let result = input;
  if (result.includes("://")) {
    result = redactUrlCredentials(result);
  }

  if (result.includes('"')) {
    result = result.replace(JSON_QUOTED_SECRET_RE, (full, key: string) => {
      if (SAFE_TOKEN_KEYS_RE.test(key) || !SENSITIVE_KEY_SUBSTRING_RE.test(key)) {
        return full;
      }
      return `"${key}":"[REDACTED]"`;
    });
  }

  if (HAS_BEARER_OR_AUTH_RE.test(result)) {
    result = result
      .replace(BEARER_TOKEN_RE, "$1 [REDACTED]")
      .replace(
        AUTH_HEADER_SECRET_RE,
        (full, lead: string, quote: string, hdr: string, sep: string, scheme: string | undefined) => {
          if (full.endsWith('"[REDACTED]"') || full.endsWith("'[REDACTED]'") || full.endsWith("[REDACTED]")) {
            return full;
          }
          const sepStr = sep === ":" ? ": " : "=";
          return scheme !== undefined
            ? `${lead}${quote}${hdr}${quote}${sepStr}${scheme} [REDACTED]`
            : `${lead}${quote}${hdr}${quote}${sepStr}[REDACTED]`;
        },
      );
  }

  if (/identified|password/i.test(result)) {
    result = redactSqlCredentials(result);
  }

  if ((result.includes("=") || result.includes(":")) && KV_SECRET_TEST_RE.test(result)) {
    result = result.replace(
      KV_SECRET_RE,
      (full, lead: string, quote: string, key: string, sep: string) => {
        if (
          SAFE_TOKEN_KEYS_RE.test(key) ||
          (quote === '"' && full.endsWith('"[REDACTED]"'))
        ) {
          return full;
        }
        return `${lead}${quote}${key}${quote}${sep}[REDACTED]`;
      },
    );
  }

  return result;
}

/**
 * Strip ANSI escapes and C0/C1 control characters (preserving tabs, converting newlines to spaces) and redact inline secrets.
 */
export function sanitizeLogText(input: string): string {
  const withoutAnsi = input.includes(ESC_CHAR)
    ? input.replace(ANSI_ESCAPE_RE, "")
    : input;
  const withoutControls = hasControlOrNewlineExceptTab(withoutAnsi)
    ? withoutAnsi.replace(STRIP_CONTROL_RE, "")
    : withoutAnsi;
  const redacted = redactInlineSecrets(withoutControls);
  return hasControlOrNewlineExceptTab(redacted)
    ? redacted.replace(CONTROL_OR_NEWLINE_RE, (ch) => (ch === "\t" ? "\t" : " "))
    : redacted;
}

/**
 * Strip ANSI escapes and non-newline C0/C1 control characters and redact inline secrets,
 * preserving newlines for multi-line diagnostic reports (e.g. InnoDB status).
 */
export function sanitizeMultilineLogText(input: string): string {
  const withoutAnsi = input.includes(ESC_CHAR)
    ? input.replace(ANSI_ESCAPE_RE, "")
    : input;
  const withoutControls = hasControlOrNewlineExceptTab(withoutAnsi)
    ? withoutAnsi
        .replace(/[\u2028\u2029]/g, "\n")
        .replace(STRIP_CONTROL_RE, "")
    : withoutAnsi;
  return redactInlineSecrets(withoutControls);
}

/**
 * Recursively sanitize an arbitrary value for safe structured logging/auditing.
 * Handles circular references, BigInt values, Error instances, and sensitive keys.
 */
interface ErrorLike {
  name: string;
  message: string;
  stack?: string;
}

function isErrorLike(value: unknown): value is ErrorLike {
  if (value instanceof Error) return true;
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.toString.call(value) === "[object Error]" &&
    "name" in value &&
    typeof value.name === "string" &&
    "message" in value &&
    typeof value.message === "string"
  );
}

function sanitizeErrorValue(value: ErrorLike): Record<string, unknown> {
  const cleanStack =
    typeof value.stack === "string"
      ? redactInlineSecrets(
          value.stack
            .replace(ANSI_ESCAPE_RE, "")
            .replace(/[\u2028\u2029]/g, " ")
            .replace(STRIP_CONTROL_RE, ""),
        )
      : undefined;
  return {
    name: sanitizeLogText(value.name),
    message: sanitizeLogText(value.message),
    ...(cleanStack !== undefined ? { stack: cleanStack } : {}),
  };
}

const MAX_SANITIZE_NODES = 1000;
const MAX_SANITIZE_ARRAY_ITEMS = 100;

interface SanitizeState {
  seen: WeakSet<object>;
  nodes: number;
}

function sanitizeRecordEntries(
  value: object,
  state: SanitizeState,
  depth: number,
): Record<string, unknown> {
  const sanitized = createNullProtoRecord();
  for (const [key, val] of Object.entries(value)) {
    if (state.nodes >= MAX_SANITIZE_NODES) {
      sanitized["_truncated"] = true;
      break;
    }
    const cleanValue =
      val !== undefined &&
      val !== null &&
      SENSITIVE_KEY_SUBSTRING_RE.test(key) &&
      !SAFE_TOKEN_KEYS_RE.test(key)
        ? "[REDACTED]"
        : sanitizeLogValueInternal(val, state, depth + 1);
    if (key === "__proto__") {
      Object.defineProperty(sanitized, key, {
        value: cleanValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      sanitized[key] = cleanValue;
    }
  }
  return sanitized;
}

function sanitizeLogValueInternal(
  value: unknown,
  state: SanitizeState,
  depth: number,
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return sanitizeLogText(value);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "function" || typeof value === "symbol") {
    return `[${typeof value}]`;
  }
  if (isErrorLike(value)) return sanitizeErrorValue(value);
  if (value instanceof URL) return sanitizeLogText(value.href);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "[Invalid Date]" : value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${String(value.byteLength)} bytes]`;
  }
  if (depth > 8) return "[MaxDepth]";
  if (typeof value !== "object") return `[${typeof value}]`;
  if (state.seen.has(value)) return "[Circular]";
  if (state.nodes >= MAX_SANITIZE_NODES) return "[Truncated]";

  state.nodes++;
  state.seen.add(value);
  try {
    if (Array.isArray(value)) {
      const cap = Math.min(value.length, MAX_SANITIZE_ARRAY_ITEMS);
      const out: unknown[] = [];
      for (let i = 0; i < cap; i++) {
        if (state.nodes >= MAX_SANITIZE_NODES) {
          out.push(`[... ${String(value.length - i)} more items]`);
          return out;
        }
        out.push(sanitizeLogValueInternal(value[i], state, depth + 1));
      }
      if (value.length > MAX_SANITIZE_ARRAY_ITEMS) {
        out.push(`[... ${String(value.length - MAX_SANITIZE_ARRAY_ITEMS)} more items]`);
      }
      return out;
    }
    if ("toJSON" in value && typeof value.toJSON === "function") {
      const serialized: unknown = Reflect.apply(value.toJSON, value, []);
      if (serialized !== value) {
        return sanitizeLogValueInternal(serialized, state, depth + 1);
      }
    }
    return sanitizeRecordEntries(value, state, depth);
  } finally {
    state.seen.delete(value);
  }
}

export function sanitizeLogValue(
  value: unknown,
  seen = new WeakSet(),
  depth = 0,
): unknown {
  return sanitizeLogValueInternal(value, { seen, nodes: 0 }, depth);
}

/**
 * Safely stringify arbitrary objects after sanitization without throwing on
 * cycles or BigInt values.
 */
const SENSITIVE_VAR_NAME_RE =
  /password|passwd|pwd|credential|secret|token|passphrase|private[_-]?key|api[_-]?key|secret[_-]?key|signing[_-]?key|master[_-]?key|_key$/i;

/**
 * Redact sensitive MySQL global/session configuration variable values.
 */
export function redactSensitiveVariableMap(
  vars: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    const safeKey = sanitizeLogText(k);
    out[safeKey] = SENSITIVE_VAR_NAME_RE.test(k) ? "********" : sanitizeLogText(v);
  }
  return out;
}

export function stripControlCharsDeep(value: unknown, depth = 0): unknown {
  if (depth > 12) return value;
  if (typeof value === "string") {
    if (!value.includes(ESC_CHAR) && !hasControlOrNewlineExceptTab(value)) return value;
    const noAnsi = value.includes(ESC_CHAR) ? value.replace(ANSI_ESCAPE_RE, "") : value;
    return noAnsi.replace(STRIP_CONTROL_RE, "").replace(/[\u2028\u2029]/g, "\n");
  }
  if (Array.isArray(value)) return value.map((item) => stripControlCharsDeep(item, depth + 1));
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const cleanKey =
      typeof k === "string" && (k.includes(ESC_CHAR) || hasControlOrNewlineExceptTab(k))
        ? k.replace(ANSI_ESCAPE_RE, "").replace(STRIP_CONTROL_RE, "")
        : k;
    out[cleanKey] = stripControlCharsDeep(v, depth + 1);
  }
  return out;
}

export function safeSanitizedJsonStringify(
  value: unknown,
  space?: number,
): string {
  try {
    return JSON.stringify(sanitizeLogValue(value), null, space);
  } catch {
    return JSON.stringify({ error: "Unserializable log payload" });
  }
}
