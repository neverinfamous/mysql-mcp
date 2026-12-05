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

/**
 * Single-pass SQL lexer: strips standard comments, unwraps MySQL (`/*!`) and
 * MariaDB (`/*M!`) executable comments, and replaces literals with placeholders.
 */
function normalizeMysqlForReadonlyCheck(sql: string): {
  normalized: string;
  valid: boolean;
} {
  const parts: string[] = [];
  let chunkStart = 0;
  let execDepth = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (ch === "'" || ch === '"' || ch === "`") {
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      i = skipLiteralEnd(sql, i, ch);
      parts.push(ch === "`" ? "`__ID__`" : "'__STR__'");
      chunkStart = i;
    } else if (isDashCommentAt(sql, i) || ch === "#") {
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      i = findLineCommentEnd(sql, ch === "#" ? i + 1 : i + 2);
      parts.push(" ");
      chunkStart = i;
    } else if (execDepth > 0 && ch === "*" && next === "/") {
      if (i > chunkStart) parts.push(sql.slice(chunkStart, i));
      execDepth--;
      i += 2;
      parts.push(" ");
      chunkStart = i;
    } else if (ch === "/" && next === "*") {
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
  const normalized =
    chunkStart === 0
      ? sql
      : (parts.push(sql.slice(chunkStart)), parts.join(""));
  return { normalized, valid: true };
}

function unwrapOuterParentheses(sql: string): string {
  let current = sql.trim();
  while (current.startsWith("(") && current.endsWith(")")) {
    let depth = 0;
    let wrappedWhole = true;
    for (let i = 0; i < current.length; i++) {
      const ch = current[i];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0 && i < current.length - 1) {
          wrappedWhole = false;
          break;
        }
        if (depth < 0) {
          return current;
        }
      }
    }
    if (!wrappedWhole || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

const MUTATING_SELECT_TAIL =
  /\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i;

const MUTATING_DML_OR_DDL =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|SET|CALL|LOAD|DO|HANDLER|FLUSH|KILL|OPTIMIZE|REPAIR|ANALYZE|RESET|PURGE|START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|LOCK\s+TABLES|UNLOCK\s+TABLES)\b/i;

/**
 * Conservative read-only SQL check for MySQL adapter barrier defense-in-depth.
 */
export function isReadOnlyMysqlStatement(sql: string): boolean {
  const lexed = normalizeMysqlForReadonlyCheck(sql);
  if (!lexed.valid) {
    return false;
  }

  const trimmed = lexed.normalized
    .replace(/^[;\s]+/, "")
    .replace(/[;\s]+$/, "")
    .trim();
  if (trimmed === "") {
    return true;
  }

  if (trimmed.includes(";")) {
    return false;
  }

  const core = unwrapOuterParentheses(trimmed);

  if (/^(?:SHOW|DESCRIBE|DESC)\b/i.test(core) || /^CHECK\s+TABLE\b/i.test(core)) {
    return !MUTATING_SELECT_TAIL.test(core);
  }

  if (/^EXPLAIN\b/i.test(core)) {
    if (/^EXPLAIN\s+ANALYZE\b/i.test(core)) {
      const tail = core
        .replace(/^EXPLAIN\s+ANALYZE(?:\s+FORMAT\s*=\s*(?:TREE|JSON|TRADITIONAL))?\s+/i, "")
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
