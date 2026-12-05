/**
 * mysql-mcp - Log & Audit Sanitizer
 *
 * Prevents log-forging (C0/C1/ANSI/newline stripping), safely serializes
 * circular structures/BigInts/Errors, and redacts credentials/tokens.
 */

import { isRecord } from "./type-guards.js";

const SAFE_TOKEN_KEYS_RE = /^(?:token_?estimate|tokens|tokenizer)$/i;

const SENSITIVE_KEY_SUBSTRING_RE =
  /password|passwd|pwd|secret|token|authorization|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private_key|dsn|connectionstring|connection_string|ssl_key|passphrase/i;

const JSON_QUOTED_SECRET_RE =
  /"([a-zA-Z0-9_-]{1,64})"\s*:\s*"((?:[^"\\]|\\.)*)(?:"|$)/g;

const KV_SECRET_RE =
  /(^|[\s,{;(])([a-zA-Z0-9_.-]*(?:password|passwd|pwd|secret|token|api_?key|access_?key|private_?key|credential|dsn|connection_?string|passphrase))\s*([=:])\s*(?:"(?:""|\\[^\r\n]|[^"\\\r\n])*"|'(?:''|\\[^\r\n]|[^'\\\r\n])*'|[^\s,;'"\r\n]{1,300})/gi;

const AUTH_HEADER_SECRET_RE =
  /\b(authorization)\s*:\s*(bearer|basic)\s+\S{1,500}/gi;

const URL_CREDENTIALS_RE =
  /(\b(?:mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb|amqp|https?|ftp):\/\/[^:\s/@"']{0,64}:)([^\s/"']{1,256})(@[^\s/"'@]{1,256}|\.\.\.$|$)/gi;

const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;

const SQL_GAP = "(?:\\s+|/\\*(?:[^*]|\\*(?!/)){0,200}\\*/){1,8}";
const SQL_OPT_GAP = "(?:\\s+|/\\*(?:[^*]|\\*(?!/)){0,200}\\*/){0,8}";
const SQL_PLUGIN_IDENT =
  "(?:`[^`\\r\\n]{1,64}`|'[A-Za-z0-9_.-]{1,64}'|\"[A-Za-z0-9_.-]{1,64}\"|[A-Za-z0-9_.-]{1,64})";
const SQL_QUOTED_LIT =
  "(?:'(?:''|\\\\[^\\r\\n]|[^'\\\\\\r\\n]){0,2048}'|\"(?:\"\"|\\\\[^\\r\\n]|[^\"\\\\\\r\\n]){0,2048}\")";

const SQL_IDENTIFIED_RE = new RegExp(
  `\\b(IDENTIFIED(?:${SQL_GAP}WITH${SQL_GAP}${SQL_PLUGIN_IDENT})?${SQL_GAP}(?:BY|AS)${SQL_GAP})(?:(RANDOM${SQL_GAP}PASSWORD)|${SQL_QUOTED_LIT})(?:(${SQL_GAP}REPLACE${SQL_GAP})${SQL_QUOTED_LIT})?`,
  "gi",
);

const SQL_SET_PASSWORD_RE = new RegExp(
  `(\\bSET${SQL_GAP}PASSWORD(?:${SQL_GAP}FOR${SQL_GAP}[^=\\r\\n;]{1,128})?${SQL_OPT_GAP}=${SQL_OPT_GAP})${SQL_QUOTED_LIT}`,
  "gi",
);

const SQL_SOURCE_PASSWORD_RE = new RegExp(
  `(\\b(?:SOURCE|MASTER)_PASSWORD${SQL_OPT_GAP}=${SQL_OPT_GAP})${SQL_QUOTED_LIT}`,
  "gi",
);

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
  /password|passwd|pwd|secret|token|api_?key|access_?key|private_?key|credential|dsn|connection_?string|passphrase/i;
const HAS_BEARER_OR_AUTH_RE = /bearer|basic|authorization/i;
const PORT_NUM_RE = /^\d{1,5}$/;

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
    result = result.replace(
      URL_CREDENTIALS_RE,
      (full, prefix: string, cred: string, suffix: string) => {
        if (suffix.startsWith("@")) return `${prefix}[REDACTED]${suffix}`;
        if (PORT_NUM_RE.test(cred)) return full;
        return `${prefix}[REDACTED]${suffix}`;
      },
    );
  }

  if (HAS_BEARER_OR_AUTH_RE.test(result)) {
    result = result
      .replace(BEARER_TOKEN_RE, "$1 [REDACTED]")
      .replace(AUTH_HEADER_SECRET_RE, "$1: $2 [REDACTED]");
  }

  if (result.includes('"')) {
    result = result.replace(JSON_QUOTED_SECRET_RE, (full, key: string) => {
      if (SAFE_TOKEN_KEYS_RE.test(key) || !SENSITIVE_KEY_SUBSTRING_RE.test(key)) {
        return full;
      }
      return `"${key}":"[REDACTED]"`;
    });
  }

  if (/identified/i.test(result)) {
    result = result.replace(
      SQL_IDENTIFIED_RE,
      (
        _m,
        prefix: string,
        randomPwd: string | undefined,
        replaceKw: string | undefined,
      ) => {
        const authPart = randomPwd ?? "'[REDACTED]'";
        return replaceKw !== undefined
          ? `${prefix}${authPart}${replaceKw}'[REDACTED]'`
          : `${prefix}${authPart}`;
      },
    );
  }
  if (/password/i.test(result)) {
    result = result
      .replace(SQL_SET_PASSWORD_RE, "$1'[REDACTED]'")
      .replace(SQL_SOURCE_PASSWORD_RE, "$1'[REDACTED]'");
  }

  if ((result.includes("=") || result.includes(":")) && KV_SECRET_TEST_RE.test(result)) {
    result = result.replace(
      KV_SECRET_RE,
      (full, lead: string, key: string, sep: string) => {
        if (SAFE_TOKEN_KEYS_RE.test(key)) {
          return full;
        }
        return `${lead}${key}${sep}[REDACTED]`;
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
  const normalized = hasControlOrNewlineExceptTab(withoutAnsi)
    ? withoutAnsi.replace(CONTROL_OR_NEWLINE_RE, (ch) =>
        ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029"
          ? " "
          : ch === "\t"
            ? "\t"
            : "",
      )
    : withoutAnsi;
  return redactInlineSecrets(normalized);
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
  /password|passwd|pwd|credential|secret|token|passphrase|private_key|api_key|secret_key|signing_key|master_key|_key$/i;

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
