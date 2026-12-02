/**
 * mysql-mcp - Log & Audit Sanitizer
 *
 * Prevents log-forging (C0/C1/ANSI/newline stripping), safely serializes
 * circular structures/BigInts/Errors, and redacts credentials/tokens.
 */

const SENSITIVE_KEY_SUBSTRING_RE =
  /password|passwd|pwd|secret|token|authorization|apikey|api_key|accesstoken|access_token|refreshtoken|refresh_token|credential|credentials|issuer|audience|jwksuri|jwks_uri|client_secret|clientsecret|private_key|dsn|connectionstring|connection_string|ssl_key/i;

const INLINE_KEY_VALUE_PATTERNS = [
  /\bpassword[=:]\s*[^\s,;]{1,100}/gi,
  /\bsecret[=:]\s*[^\s,;]{1,100}/gi,
  /\btoken[=:]\s*[^\s,;]{1,100}/gi,
  /\bauthorization:\s*bearer\s+\S{1,500}/gi,
];

const URL_CREDENTIALS_RE =
  /(\b(?:mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb|amqp|https?):\/\/[^:\s/@]{1,64}:)[^@\s]{1,128}(@)/gi;

const BEARER_TOKEN_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;

const ESC_CHAR = String.fromCharCode(0x1b);
const ANSI_ESCAPE_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const NEWLINE_RE = /[\r\n]/g;
const STRIP_CONTROL_RE = new RegExp(
  `[${String.fromCharCode(0x00)}-${String.fromCharCode(0x08)}${String.fromCharCode(0x0b)}${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  "g",
);

const MAX_REDACT_LENGTH = 10_000;

/**
 * Redact inline credentials, bearer tokens, and URL passwords from a string.
 */
export function redactInlineSecrets(input: string): string {
  if (input.length > MAX_REDACT_LENGTH) {
    return (
      redactInlineSecrets(input.slice(0, MAX_REDACT_LENGTH)) + "...[TRUNCATED]"
    );
  }

  let result = input
    .replace(URL_CREDENTIALS_RE, "$1[REDACTED]$2")
    .replace(BEARER_TOKEN_RE, "$1 [REDACTED]");

  for (const pattern of INLINE_KEY_VALUE_PATTERNS) {
    result = result.replace(pattern, (match) => {
      const colonIdx = match.indexOf(":");
      const equalIdx = match.indexOf("=");
      const sepIdx =
        colonIdx >= 0 && equalIdx >= 0
          ? Math.min(colonIdx, equalIdx)
          : colonIdx >= 0
            ? colonIdx
            : equalIdx;
      return sepIdx >= 0 ? match.slice(0, sepIdx + 1) + "[REDACTED]" : "[REDACTED]";
    });
  }

  return result;
}

/**
 * Strip ANSI escapes and C0/C1 control characters (preserving tabs, converting newlines to spaces) and redact inline secrets.
 */
export function sanitizeLogText(input: string): string {
  const withoutAnsi = input.replace(ANSI_ESCAPE_RE, "");
  const normalized = withoutAnsi
    .replace(NEWLINE_RE, " ")
    .replace(STRIP_CONTROL_RE, "");
  return redactInlineSecrets(normalized);
}

/**
 * Recursively sanitize an arbitrary value for safe structured logging/auditing.
 * Handles circular references, BigInt values, Error instances, and sensitive keys.
 */
export function sanitizeLogValue(
  value: unknown,
  seen = new WeakSet(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return sanitizeLogText(value);
  }
  if (typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "function" || typeof value === "symbol") {
    return `[${typeof value}]`;
  }
  if (value instanceof Error) {
    return {
      name: sanitizeLogText(value.name),
      message: sanitizeLogText(value.message),
      ...(value.stack !== undefined
        ? { stack: redactInlineSecrets(value.stack) }
        : {}),
    };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    return `[Buffer ${String(value.byteLength)} bytes]`;
  }
  if (depth > 8) {
    return "[MaxDepth]";
  }
  if (typeof value !== "object") {
    return `[${typeof value}]`;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item, seen, depth + 1));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (
      SENSITIVE_KEY_SUBSTRING_RE.test(key) &&
      val !== undefined &&
      val !== null
    ) {
      sanitized[key] = "[REDACTED]";
    } else {
      sanitized[key] = sanitizeLogValue(val, seen, depth + 1);
    }
  }
  return sanitized;
}

/**
 * Safely stringify arbitrary objects after sanitization without throwing on
 * cycles or BigInt values.
 */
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
