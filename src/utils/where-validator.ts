/**
 * mysql-mcp - WHERE Clause Security Validator
 *
 * Single-pass SQL lexer and pattern validator for WHERE predicates.
 */

import { ValidationError } from "../types/modules/errors.js";

const DANGEROUS_WHERE_PATTERNS = [
  // Stacked queries - any semicolon outside string literals
  /;/,
  // Query manipulation keywords (including DISTINCT / parenthesized set ops)
  /\b(?:UNION|EXCEPT|INTERSECT)\b/i,
  // Subquery injection - SELECT/WITH/TABLE/VALUES inside WHERE (data exfiltration)
  /\(\s*(?:SELECT|WITH|TABLE|VALUES)\b/i,
  // File export / import / INTO variable operations and session-variable assignment
  /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i,
  /\bINTO\s+@/i,
  /:=/,
  /\bLOAD_FILE\s*\(/i,
  // Locking, ordering, grouping, limiting, and procedure clauses
  /\bFOR\s+(?:UPDATE|SHARE)\b/i,
  /\bLOCK\s+IN\s+SHARE\s+MODE\b/i,
  /\b(?:ORDER\s+BY|GROUP\s+BY|HAVING|LIMIT|PROCEDURE\s+ANALYSE)\b/i,
  // System schema probing (case-insensitive across mysql, sys, information_schema, performance_schema)
  /\b(?:INFORMATION_SCHEMA|PERFORMANCE_SCHEMA)\b/i,
  /\b(?:MYSQL|SYS)\s*\./i,
  // Timing & locking side-channel functions
  /\b(?:BENCHMARK|SLEEP|GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_FREE_LOCK|IS_USED_LOCK)\s*\(/i,
];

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
  let parenDepth = 0;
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

    if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      if (parenDepth === 0) {
        throw new ValidationError(
          "WHERE clause contains unbalanced parentheses",
          "where",
        );
      }
      parenDepth--;
    }

    i += 1;
  }

  if (parenDepth !== 0) {
    throw new ValidationError(
      "WHERE clause contains unbalanced parentheses",
      "where",
    );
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
 * backticks, parenthesis balance, and inline/block/hash comments).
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
