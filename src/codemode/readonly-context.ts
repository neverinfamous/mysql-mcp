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

/**
 * Lexer-safe SQL comment stripper preserving single-quoted, double-quoted,
 * and backtick-quoted MySQL literals/identifiers.
 */
function stripMysqlComments(sql: string): string {
  let out = "";
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < len) {
        const c = sql[i] ?? "";
        out += c;
        if (c === "\\" && quote !== "`" && i + 1 < len) {
          i++;
          out += sql[i] ?? "";
          i++;
          continue;
        }
        if (c === quote) {
          if (sql[i + 1] === quote) {
            i++;
            out += sql[i] ?? "";
            i++;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "-" && next === "-" && /\s|$/.test(sql[i + 2] ?? "")) {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      continue;
    }

    if (ch === "#") {
      i++;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      // Do NOT strip MySQL conditional execution comments `/*! ... */` so any
      // mutating keywords hidden inside `/*!50000 DROP ... */` remain visible!
      if (sql[i + 2] === "!") {
        out += " ";
        i += 3;
        while (i < len && /\d/.test(sql[i] ?? "")) {
          i++;
        }
        continue;
      }
      i += 2;
      while (i < len && !(sql[i] === "*" && sql[i + 1] === "/")) {
        i++;
      }
      i += 2;
      out += " ";
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

const MUTATING_SELECT_TAIL =
  /\bINTO\s+(?:OUTFILE|DUMPFILE)\b|\bFOR\s+(?:UPDATE|SHARE)\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/i;

const MUTATING_DML_OR_DDL =
  /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE|RENAME|GRANT|REVOKE|SET|CALL|LOAD|DO|HANDLER|FLUSH|KILL|OPTIMIZE|REPAIR|ANALYZE|RESET|PURGE|START\s+TRANSACTION|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|LOCK\s+TABLES|UNLOCK\s+TABLES)\b/i;

/**
 * Conservative read-only SQL check for MySQL adapter barrier defense-in-depth.
 */
export function isReadOnlyMysqlStatement(sql: string): boolean {
  const cleaned = stripMysqlComments(sql)
    .replace(/\*\//g, " ")
    .replace(/^[;\s]+/, "")
    .replace(/[;\s]+$/, "")
    .trim();
  if (cleaned === "") {
    return true;
  }

  // Reject stacked statements (unquoted internal semicolons)
  const withoutStrings = cleaned
    .replace(/'(?:\\.|''|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|""|[^"\\])*"/g, '""')
    .replace(/`(?:``|[^`])*`/g, "``");
  if (withoutStrings.includes(";")) {
    return false;
  }

  if (/^(?:SHOW|DESCRIBE|DESC)\b/i.test(withoutStrings)) {
    return true;
  }

  if (/^EXPLAIN\b/i.test(withoutStrings)) {
    // EXPLAIN ANALYZE actually executes the underlying statement in MySQL 8.0+
    if (/^EXPLAIN\s+ANALYZE\b/i.test(withoutStrings)) {
      return !MUTATING_DML_OR_DDL.test(withoutStrings);
    }
    return true;
  }

  if (/^(?:SELECT|VALUES|TABLE)\b/i.test(withoutStrings)) {
    return !MUTATING_SELECT_TAIL.test(withoutStrings);
  }

  if (/^WITH\b/i.test(withoutStrings)) {
    return (
      !MUTATING_DML_OR_DDL.test(withoutStrings) &&
      !MUTATING_SELECT_TAIL.test(withoutStrings)
    );
  }

  return false;
}
