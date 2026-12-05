/**
 * mysql-mcp - Input Validators
 *
 * Centralized input validation utilities for SQL security.
 */

import { ValidationError } from "../types/modules/errors.js";

export { ValidationError };

/**
 * Valid MySQL identifier pattern
 * - Must start with letter or underscore
 * - Can contain letters, numbers, underscores
 * - Max length 64 characters (MySQL limit)
 */
const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;

/**
 * Extended identifier pattern allowing dots for schema.table format
 */
const QUALIFIED_IDENTIFIER_PATTERN =
  /^[a-zA-Z_][a-zA-Z0-9_]{0,63}(\.[a-zA-Z_][a-zA-Z0-9_]{0,63})?$/;

/**
 * Dangerous patterns in WHERE clauses after single-pass literal/backtick normalization
 */
const DANGEROUS_WHERE_PATTERNS = [
  // Stacked queries - any semicolon outside string literals
  /;/,
  // Query manipulation keywords (including DISTINCT / parenthesized set ops)
  /\b(?:UNION|EXCEPT|INTERSECT)\b/i,
  // Subquery injection - SELECT/WITH/TABLE/VALUES inside WHERE (data exfiltration)
  /\(\s*(?:SELECT|WITH|TABLE|VALUES)\b/i,
  // File export / import operations
  /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i,
  /\bLOAD_FILE\s*\(/i,
  // System schema probing (case-insensitive across mysql, sys, information_schema, performance_schema)
  /\b(?:INFORMATION_SCHEMA|PERFORMANCE_SCHEMA)\b/i,
  /\b(?:MYSQL|SYS)\s*\./i,
  // Timing & locking side-channel functions
  /\b(?:BENCHMARK|SLEEP|GET_LOCK|RELEASE_LOCK|IS_FREE_LOCK|IS_USED_LOCK)\s*\(/i,
];

/**
 * Validate a SQL identifier (table name, column name, schema name)
 *
 * @throws ValidationError if identifier is invalid
 */
export function validateIdentifier(
  name: string,
  type:
    | "table"
    | "column"
    | "schema"
    | "database"
    | "index"
    | "view"
    | "event"
    | "procedure"
    | "function"
    | "role"
    | "charset"
    | "collation"
    | "partition" = "table",
): void {
  if (!name || typeof name !== "string") {
    throw new ValidationError(`${type} name must be a non-empty string`, type);
  }

  if (name.length > 64) {
    throw new ValidationError(
      `${type} name exceeds maximum length of 64 characters`,
      type,
    );
  }

  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new ValidationError(
      `Invalid ${type} name: must start with letter/underscore and contain only alphanumeric characters`,
      type,
    );
  }
}

const MYSQL_USER_HOST_PATTERN = /^[a-zA-Z0-9_%.\-@]+$/;

/**
 * Validate a MySQL user or host value for safe interpolation
 */
export function validateMySQLUserHost(
  value: string,
  type: "user" | "host" | "role" = "user",
): void {
  if (!value || typeof value !== "string") {
    throw new ValidationError(`${type} must be a non-empty string`, type);
  }

  const maxLength = type === "host" ? 255 : 32;
  if (value.length > maxLength) {
    throw new ValidationError(
      `${type} exceeds maximum length of ${maxLength} characters`,
      type,
    );
  }

  if (!MYSQL_USER_HOST_PATTERN.test(value)) {
    throw new ValidationError(
      `Invalid ${type}: contains disallowed characters. Only alphanumeric, underscore, percent, dot, hyphen, and @ are allowed.`,
      type,
    );
  }
}

/**
 * Validate a qualified identifier (e.g., schema.table)
 */
export function validateQualifiedIdentifier(
  name: string,
  type: "table" | "column" | "view" | "trigger" = "table",
): void {
  if (!name || typeof name !== "string") {
    throw new ValidationError(`${type} name must be a non-empty string`, type);
  }

  if (!QUALIFIED_IDENTIFIER_PATTERN.test(name)) {
    throw new ValidationError(
      `Invalid ${type} name: must be alphanumeric with optional schema prefix (schema.name)`,
      type,
    );
  }
}

/**
 * Escape a SQL identifier for safe inclusion inside backticks
 */
export function escapeIdentifier(name: string): string {
  return name.replace(/`/g, "``");
}

function consumeQuotedString(
  sql: string,
  start: number,
  quote: string,
): number {
  let i = start + 1;
  while (i < sql.length) {
    const c = sql.charAt(i);
    if (c === "\\") {
      if (i + 1 >= sql.length) {
        throw new ValidationError(
          `WHERE clause contains unbalanced ${quote === "'" ? "single" : "double"} quotes`,
          "where",
        );
      }
      i += 2;
      continue;
    }
    if (c === quote) {
      if (sql.charAt(i + 1) === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  throw new ValidationError(
    `WHERE clause contains unbalanced ${quote === "'" ? "single" : "double"} quotes`,
    "where",
  );
}

function consumeBacktickIdent(
  sql: string,
  start: number,
): { ident: string; nextPos: number } {
  let i = start + 1;
  let chunkStart = i;
  let chunks: string[] | null = null;
  while (i < sql.length) {
    const c = sql.charAt(i);
    if (c === "`") {
      if (sql.charAt(i + 1) === "`") {
        chunks ??= [];
        if (i > chunkStart) chunks.push(sql.slice(chunkStart, i));
        chunks.push("`");
        i += 2;
        chunkStart = i;
        continue;
      }
      if (chunks === null) {
        return { ident: sql.slice(chunkStart, i), nextPos: i + 1 };
      }
      if (i > chunkStart) chunks.push(sql.slice(chunkStart, i));
      return { ident: chunks.join(""), nextPos: i + 1 };
    }
    i += 1;
  }
  throw new ValidationError(
    "WHERE clause contains unbalanced backtick identifier",
    "where",
  );
}

function scanWhereSinglePass(trimmed: string): string {
  const chunks: string[] = [];
  let chunkStart = 0;
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    const ch = trimmed.charAt(i);
    const next = trimmed.charAt(i + 1);

    if (ch === "'" || ch === '"') {
      if (i > chunkStart) chunks.push(trimmed.slice(chunkStart, i));
      i = consumeQuotedString(trimmed, i, ch);
      chunks.push("'__STR__'");
      chunkStart = i;
      continue;
    }

    if (ch === "`") {
      if (i > chunkStart) chunks.push(trimmed.slice(chunkStart, i));
      const parsed = consumeBacktickIdent(trimmed, i);
      chunks.push(
        /^[a-zA-Z0-9_$]+$/.test(parsed.ident) ? parsed.ident : "`__ID__`",
      );
      i = parsed.nextPos;
      chunkStart = i;
      continue;
    }

    const isDashComment =
      ch === "-" &&
      next === "-" &&
      (i + 2 >= len || /\s/.test(trimmed.charAt(i + 2)) || trimmed.charCodeAt(i + 2) < 32);
    if (isDashComment || ch === "#" || (ch === "/" && next === "*")) {
      throw new ValidationError(
        "WHERE clause contains potentially dangerous SQL patterns",
        "where",
      );
    }

    i += 1;
  }

  if (chunks.length === 0) {
    return trimmed;
  }
  if (chunkStart < len) {
    chunks.push(trimmed.slice(chunkStart));
  }
  return chunks.join("");
}

/**
 * Validate a WHERE clause for dangerous SQL injection patterns using
 * single-pass lexical scanning (handling backslash escapes, doubled quotes,
 * backticks, and inline/block/hash comments).
 */
export function validateWhereClause(where: string | undefined): void {
  if (where === undefined || where === null || typeof where !== "string") {
    return;
  }

  const trimmed = where.trim();
  if (trimmed.length === 0) {
    return;
  }

  const sanitized = scanWhereSinglePass(trimmed);

  for (const pattern of DANGEROUS_WHERE_PATTERNS) {
    if (pattern.test(sanitized)) {
      throw new ValidationError(
        "WHERE clause contains potentially dangerous SQL patterns",
        "where",
      );
    }
  }
}

const VALID_MYSQL_PRIVILEGES = new Set([
  "ALL",
  "ALL PRIVILEGES",
  "ALTER",
  "ALTER ROUTINE",
  "CREATE",
  "CREATE ROLE",
  "CREATE ROUTINE",
  "CREATE TABLESPACE",
  "CREATE TEMPORARY TABLES",
  "CREATE USER",
  "CREATE VIEW",
  "DELETE",
  "DROP",
  "DROP ROLE",
  "EVENT",
  "EXECUTE",
  "FILE",
  "GRANT OPTION",
  "INDEX",
  "INSERT",
  "LOCK TABLES",
  "PROCESS",
  "REFERENCES",
  "RELOAD",
  "REPLICATION CLIENT",
  "REPLICATION SLAVE",
  "SELECT",
  "SHOW DATABASES",
  "SHOW VIEW",
  "SHUTDOWN",
  "SUPER",
  "TRIGGER",
  "UPDATE",
  "USAGE",
]);

/**
 * Validate a MySQL privilege keyword against the allowlist
 */
export function validateMySQLPrivilege(privilege: string): void {
  if (!privilege || typeof privilege !== "string") {
    throw new ValidationError(
      "Privilege must be a non-empty string",
      "privilege",
    );
  }

  const normalized = privilege.trim().toUpperCase();
  if (!VALID_MYSQL_PRIVILEGES.has(normalized)) {
    throw new ValidationError(
      `Invalid MySQL privilege: '${privilege}'. Must be a valid MySQL privilege keyword.`,
      "privilege",
    );
  }
}

/**
 * Escape a SQL LIKE pattern string literal safely (escaping backslashes and single quotes)
 * while preserving SQL LIKE wildcard characters (`%` and `_`).
 */
export function escapeLikePattern(pattern: string): string {
  return pattern.replace(/\\/g, "\\\\").replace(/'/g, "''");
}

/**
 * Escape a literal substring for LIKE matching so `%`, `_`, `\`, and `'` match literally.
 */
export function escapeLikeLiteral(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/'/g, "''");
}

/**
 * Escape LIKE wildcards (`\`, `%`, `_`) for `?`-bound SQL LIKE parameters (without doubling `'`).
 */
export function escapeLikeParam(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
}

/**
 * Escape a plain string value for single-quoted MySQL SQL string literals.
 */
export function escapeSqlStringLiteral(val: string): string {
  return val
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "''")
    .replaceAll("\0", "\\0")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replaceAll("\x1a", "\\Z");
}

/**
 * Escape a potentially qualified table name (`table` -> `` `table` ``, `db.table` -> `` `db`.`table` ``)
 */
export function escapeQualifiedTable(table: string): string {
  const parsed = parseQualifiedTable(table);
  if (parsed.schema !== undefined && parsed.schema !== "") {
    return `\`${escapeIdentifier(parsed.schema)}\`.\`${escapeIdentifier(parsed.table)}\``;
  }
  return `\`${escapeIdentifier(parsed.table)}\``;
}

function unquotePart(part: string): string {
  const trimmed = part.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/``/g, "`");
  }
  return trimmed.replace(/`/g, "");
}

/**
 * Parse a potentially qualified table name into schema and table,
 * respecting backtick quoting and escaped double-backticks.
 */
export function parseQualifiedTable(
  table: string,
): { schema?: string; table: string } {
  let inBacktick = false;
  let splitIdx = -1;
  for (let i = 0; i < table.length; i += 1) {
    const ch = table.charAt(i);
    if (ch === "`") {
      if (inBacktick && table.charAt(i + 1) === "`") {
        i += 1;
      } else {
        inBacktick = !inBacktick;
      }
    } else if (ch === "." && !inBacktick) {
      splitIdx = i;
      break;
    }
  }
  if (splitIdx !== -1) {
    return {
      schema: unquotePart(table.slice(0, splitIdx)),
      table: unquotePart(table.slice(splitIdx + 1)),
    };
  }
  return {
    table: unquotePart(table),
  };
}

/**
 * Strictly coerce string representations of finite decimal numbers to numbers.
 * Rejects booleans, null, objects, empty strings, hex/octal/binary literals, and NaN/Infinity.
 */
export function coerceStrictNumber(val: unknown): unknown {
  if (val === undefined || typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return val;
}

/**
 * Strictly coerce string representations of safe base-10 integers.
 * Rejects decimals, booleans, null, objects, empty strings, hex, and exponents.
 */
export function coerceStrictInt(val: unknown): unknown {
  if (val === undefined || typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^[+-]?\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
  }
  return val;
}

/**
 * Strictly coerce string/numeric boolean flags (`"true"`/`"false"`, optionally `"1"`/`"0"` / `1`/`0`).
 * Returns unrecognized values untouched so downstream Zod boolean validation rejects them.
 */
export function coerceStrictBoolean(val: unknown, allowNumeric = false): unknown {
  if (val === undefined || typeof val === "boolean") return val;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || (allowNumeric && lower === "1")) return true;
    if (lower === "false" || (allowNumeric && lower === "0")) return false;
  } else if (allowNumeric && typeof val === "number") {
    if (val === 1) return true;
    if (val === 0) return false;
  }
  return val;
}
