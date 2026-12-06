/**
 * mysql-mcp - Execution-Scoped Code Mode Readonly Context
 *
 * Provides an independent AsyncLocalStorage defense-in-depth barrier so that
 * when `mysql_execute_code` runs with `readonly: true`, database adapter write
 * paths (`QueryExecutor` non-read SQL, `rawQuery`, and `TransactionManager`)
 * fail closed even if a tool or alias were ever mis-annotated.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { QueryError } from "../types/modules/errors.js";

const readonlyStorage = new AsyncLocalStorage<boolean>();

export function runInReadonlyContext<T>(
  readonly: boolean,
  fn: () => T,
): T {
  return readonlyStorage.run(readonly, fn);
}

export function isReadonlyContextActive(): boolean {
  return readonlyStorage.getStore() === true;
}

export function assertWriteAllowedInContext(operation: string): void {
  if (readonlyStorage.getStore() === true) {
    throw new QueryError(
      `Readonly mode: ${operation} is blocked in Code Mode readonly context`,
    );
  }
}

function isDashCommentAt(sql: string, i: number): boolean {
  if (sql[i] !== "-" || sql[i + 1] !== "-") return false;
  if (i + 2 >= sql.length) return true;
  const ch = sql[i + 2] ?? "";
  return /\s/.test(ch) || sql.charCodeAt(i + 2) < 32;
}

// [INVARIANT]: Assumes MySQL server does not enable NO_BACKSLASH_ESCAPES (enforced off by ConnectionPool.initializeConnection).
function skipLiteralEnd(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "\\" && quote !== "`") {
      i += 2;
      continue;
    }
    if (c === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return sql.length;
}

function execBangEnd(sql: string, i: number): number {
  if (sql[i + 2] === "!") return i + 3;
  if ((sql[i + 2] === "M" || sql[i + 2] === "m") && sql[i + 3] === "!") {
    return i + 4;
  }
  return -1;
}

function findLineCommentEnd(sql: string, start: number): number {
  const nl = sql.indexOf("\n", start);
  const cr = sql.indexOf("\r", start);
  if (nl === -1 && cr === -1) return sql.length;
  if (nl === -1) return cr;
  if (cr === -1) return nl;
  return nl < cr ? nl : cr;
}

function advanceSlashStarComment(
  sql: string,
  pos: number,
  execDepth: number,
): { nextPos: number; nextExecDepth: number } | null {
  const bangEnd = execBangEnd(sql, pos);
  if (bangEnd !== -1) {
    const nextExecDepth = execDepth + 1;
    if (nextExecDepth > 10) return null;
    let cursor = bangEnd;
    while (cursor < sql.length) {
      const code = sql.charCodeAt(cursor);
      if (code < 48 || code > 57) break;
      cursor++;
    }
    return { nextPos: cursor, nextExecDepth };
  }
  const closeIdx = sql.indexOf("*/", pos + 2);
  return closeIdx === -1 ? null : { nextPos: closeIdx + 2, nextExecDepth: execDepth };
}

function isAsciiWs(code: number): boolean {
  return code <= 32;
}

/**
 * Single-pass SQL lexer: strips standard comments, unwraps MySQL (`/*!`) and
 * MariaDB (`/*M!`) executable comments, and replaces literals with placeholders.
 */
function normalizeMysqlForReadonlyCheck(sql: string): {
  normalized: string;
  valid: boolean;
} {
  let parts: string[] | null = null;
  let chunkStart = 0;
  let execDepth = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const code = sql.charCodeAt(i);

    if (code === 39 || code === 34 || code === 96) {
      parts ??= [];
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      i = skipLiteralEnd(sql, i, code === 39 ? "'" : code === 34 ? '"' : "`");
      parts.push(code === 96 ? "`__ID__`" : "'__STR__'");
      chunkStart = i;
    } else if (code === 35 || (code === 45 && isDashCommentAt(sql, i))) {
      parts ??= [];
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      i = findLineCommentEnd(sql, code === 35 ? i + 1 : i + 2);
      parts.push(" ");
      chunkStart = i;
    } else if (execDepth > 0 && code === 42 && sql.charCodeAt(i + 1) === 47) {
      parts ??= [];
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      execDepth--;
      i += 2;
      parts.push(" ");
      chunkStart = i;
    } else if (code === 47 && sql.charCodeAt(i + 1) === 42) {
      parts ??= [];
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      const res = advanceSlashStarComment(sql, i, execDepth);
      if (res === null) return { normalized: "", valid: false };
      execDepth = res.nextExecDepth;
      i = res.nextPos;
      parts.push(" ");
      chunkStart = i;
    } else {
      i++;
    }
  }

  if (execDepth !== 0) {
    return { normalized: "", valid: false };
  }
  if (parts === null) {
    return { normalized: sql, valid: true };
  }
  if (chunkStart < len) {
    parts.push(sql.slice(chunkStart));
  }
  return { normalized: parts.join(""), valid: true };
}

/** Trim ASCII whitespace bounds and peel balanced outer parentheses in one O(N) scan. */
function unwrapOuterParentheses(sql: string): string {
  let left = 0;
  let right = sql.length - 1;
  while (left <= right && isAsciiWs(sql.charCodeAt(left))) left++;
  while (right >= left && isAsciiWs(sql.charCodeAt(right))) right--;
  if (left > right || sql.charCodeAt(left) !== 40 || sql.charCodeAt(right) !== 41) {
    return sql.slice(left, right + 1);
  }

  // Track depth only from outermost leading '(' layers; minDepth across interior determines max peelable shells
  let depth = 0;
  let leadingParens = 0;
  let i = left;
  while (i <= right && sql.charCodeAt(i) === 40) {
    leadingParens++;
    depth++;
    i++;
    while (i <= right && isAsciiWs(sql.charCodeAt(i))) i++;
  }
  let minDepth = depth;
  for (; i <= right; i++) {
    const code = sql.charCodeAt(i);
    if (code === 40) {
      depth++;
    } else if (code === 41) {
      depth--;
      if (depth < 0) return sql.slice(left, right + 1);
      if (i < right && depth < minDepth) {
        // Check if remaining tail after i is only whitespace/closing parens
        let j = i + 1;
        while (j <= right && isAsciiWs(sql.charCodeAt(j))) j++;
        if (j <= right && sql.charCodeAt(j) !== 41) {
          minDepth = depth;
        }
      }
    }
  }
  if (depth !== 0) return sql.slice(left, right + 1);
  const peelCount = Math.min(leadingParens, minDepth);
  for (let p = 0; p < peelCount; p++) {
    while (left <= right && isAsciiWs(sql.charCodeAt(left))) left++;
    if (left <= right && sql.charCodeAt(left) === 40) left++;
    while (left <= right && isAsciiWs(sql.charCodeAt(left))) left++;
    while (right >= left && isAsciiWs(sql.charCodeAt(right))) right--;
    if (right >= left && sql.charCodeAt(right) === 41) right--;
    while (right >= left && isAsciiWs(sql.charCodeAt(right))) right--;
  }
  return sql.slice(left, right + 1);
}

const MUTATING_SELECT_TAIL =
  /\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bINTO\s*@|:=|\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b|\b(?:GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|IS_FREE_LOCK|IS_USED_LOCK)\s*\(/i;

const MUTATING_DML_OR_DDL =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|SET|CALL|LOAD|DO|HANDLER|FLUSH|KILL|OPTIMIZE|REPAIR|ANALYZE|RESET|PURGE|START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|LOCK\s+TABLES|UNLOCK\s+TABLES)\b/i;

function isSemicolonOrSpace(ch: string): boolean {
  const code = ch.charCodeAt(0);
  if (code <= 32 || code === 59) return true;
  if (code <= 127) return false;
  return /\s/.test(ch);
}

function trimSemicolonsAndWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && isSemicolonOrSpace(value[start] ?? "")) {
    start++;
  }
  while (end > start && isSemicolonOrSpace(value[end - 1] ?? "")) {
    end--;
  }
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * Conservative read-only SQL check for MySQL adapter barrier defense-in-depth.
 */
export function isReadOnlyMysqlStatement(sql: string): boolean {
  const lexed = normalizeMysqlForReadonlyCheck(sql);
  if (!lexed.valid) {
    return false;
  }

  const trimmed = trimSemicolonsAndWhitespace(lexed.normalized);
  if (trimmed === "") {
    return true;
  }

  if (trimmed.includes(";")) {
    return false;
  }

  const core = unwrapOuterParentheses(trimmed);

  if (/^SHOW\b/i.test(core) || /^CHECK\s+TABLE\b/i.test(core)) {
    return !MUTATING_SELECT_TAIL.test(core);
  }

  if (/^(?:EXPLAIN|DESCRIBE|DESC)\b/i.test(core)) {
    if (/^(?:EXPLAIN|DESCRIBE|DESC)\s+ANALYZE\b/i.test(core)) {
      const tail = core
        .replace(/^(?:EXPLAIN|DESCRIBE|DESC)\s+ANALYZE(?:\s+FORMAT\s*=\s*(?:TREE|JSON|TRADITIONAL))?\s+/i, "")
        .trim();
      return (
        !MUTATING_DML_OR_DDL.test(tail) &&
        !MUTATING_SELECT_TAIL.test(tail) &&
        /^(?:SELECT|VALUES|TABLE|WITH|\()/i.test(tail)
      );
    }
    return !MUTATING_SELECT_TAIL.test(core);
  }

  if (/^(?:SELECT|VALUES|TABLE)\b/i.test(core)) {
    return !MUTATING_SELECT_TAIL.test(core);
  }

  if (/^WITH\b/i.test(core)) {
    return !MUTATING_DML_OR_DDL.test(core) && !MUTATING_SELECT_TAIL.test(core);
  }

  return false;
}
