/**
 * mysql-mcp - SHOW / RENAME / CALL / LOCK / FLUSH / EXPLAIN SQL Target Parsers
 *
 * Extracted from sql-target-ddl to keep auth statement modules well under 450 lines.
 */

import type { ResourceTarget, SqlToken } from "./sql-lexer.js";
import {
  handleDdlKeyword,
  isIdentToken,
  isKw,
  isTargetIdent,
  parseQualifiedIdent,
  scanTableCommaList,
} from "./sql-target-ddl.js";

const NON_TABLE_EXPLAIN_TARGETS = new Set([
  "SELECT", "VALUES", "WITH", "INSERT", "UPDATE", "DELETE",
  "REPLACE", "SHOW", "FOR", "SET",
]);

function handleShowCommand(
  tokens: SqlToken[],
  idx: number,
  targets: ResourceTarget[],
  state: { hasDynamicOrGlobal: boolean },
): number {
  let i = idx + 1;
  if (isKw(tokens[i], "FULL") || isKw(tokens[i], "EXTENDED")) i++;

  if (isKw(tokens[i], "CREATE")) {
    i++;
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed === undefined) {
      state.hasDynamicOrGlobal = true;
      return idx + 1;
    }
    if (isKw(tokens[i], "TABLE") || isKw(tokens[i], "VIEW")) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    if (
      isKw(tokens[i], "DATABASE") ||
      isKw(tokens[i], "SCHEMA") ||
      isKw(tokens[i], "TRIGGER") ||
      isKw(tokens[i], "EVENT") ||
      isKw(tokens[i], "PROCEDURE") ||
      isKw(tokens[i], "FUNCTION")
    ) {
      const db =
        parsed.target.database ??
        (isKw(tokens[i], "DATABASE") || isKw(tokens[i], "SCHEMA")
          ? parsed.target.table
          : undefined);
      if (db !== undefined) targets.push({ database: db });
      return parsed.nextIdx;
    }
    state.hasDynamicOrGlobal = true;
    return idx + 1;
  }

  if (
    isKw(tokens[i], "COLUMNS") ||
    isKw(tokens[i], "FIELDS") ||
    isKw(tokens[i], "INDEX") ||
    isKw(tokens[i], "INDEXES") ||
    isKw(tokens[i], "KEYS")
  ) {
    i++;
    if (isKw(tokens[i], "FROM") || isKw(tokens[i], "IN")) {
      const tbl = parseQualifiedIdent(tokens, i + 1);
      if (tbl === undefined) {
        state.hasDynamicOrGlobal = true;
        return idx + 1;
      }
      i = tbl.nextIdx;
      const nextDbTok = tokens[i + 1];
      if ((isKw(tokens[i], "FROM") || isKw(tokens[i], "IN")) && isTargetIdent(nextDbTok)) {
        targets.push({ database: nextDbTok.value, table: tbl.target.table ?? tbl.target.database ?? "" });
        return i + 2;
      }
      targets.push(tbl.target);
      return i;
    }
    state.hasDynamicOrGlobal = true;
    return idx + 1;
  }

  if (isKw(tokens[i], "OPEN") && isKw(tokens[i + 1], "TABLES")) i += 2;
  else if (isKw(tokens[i], "TABLE") && isKw(tokens[i + 1], "STATUS")) i += 2;
  else if (isKw(tokens[i], "TABLES") || isKw(tokens[i], "TRIGGERS") || isKw(tokens[i], "EVENTS")) i++;
  else {
    state.hasDynamicOrGlobal = true;
    return idx + 1;
  }

  const dbTok = tokens[i + 1];
  if ((isKw(tokens[i], "FROM") || isKw(tokens[i], "IN")) && isTargetIdent(dbTok)) {
    targets.push({ database: dbTok.value });
    return i + 2;
  }
  return i;
}

function handleRenameLikeExplain(
  tokens: SqlToken[],
  i: number,
  targets: ResourceTarget[],
): number | undefined {
  const prev = i > 0 ? tokens[i - 1] : undefined;

  if (isKw(tokens[i], "RENAME") && isKw(tokens[i + 1], "TABLE")) {
    let k = i + 2;
    while (k < tokens.length) {
      const fromT = parseQualifiedIdent(tokens, k);
      if (fromT === undefined) break;
      targets.push(fromT.target);
      k = fromT.nextIdx;
      if (isKw(tokens[k], "TO")) {
        const toT = parseQualifiedIdent(tokens, k + 1);
        if (toT !== undefined) {
          targets.push(toT.target);
          k = toT.nextIdx;
        }
      }
      if (tokens[k]?.kind !== "comma") break;
      k++;
    }
    return k;
  }

  if (isKw(tokens[i], "RENAME") && (isKw(tokens[i + 1], "TO") || isKw(tokens[i + 1], "AS"))) {
    const parsed = parseQualifiedIdent(tokens, i + 2);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }

  if (isKw(tokens[i], "LIKE")) {
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed !== undefined && (prev?.kind === "lparen" || isIdentToken(prev))) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }

  if (isKw(tokens[i], "DESCRIBE") || isKw(tokens[i], "DESC") || isKw(tokens[i], "EXPLAIN")) {
    let k = i + 1;
    while (isKw(tokens[k], "ANALYZE") || isKw(tokens[k], "EXTENDED") || isKw(tokens[k], "PARTITIONS")) k++;
    if (isKw(tokens[k], "FORMAT")) k += tokens[k + 1]?.value === "=" ? 3 : 2;
    if (isKw(tokens[k], "TABLE")) k++;
    const nextTok = tokens[k];
    if (nextTok?.kind === "word" && NON_TABLE_EXPLAIN_TARGETS.has(nextTok.upper)) return undefined;
    const parsed = parseQualifiedIdent(tokens, k);
    if (parsed !== undefined && tokens[parsed.nextIdx]?.kind !== "dot") {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
  }
  return undefined;
}

function handleLockOrCallKeyword(
  tokens: SqlToken[],
  i: number,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
): number | undefined {
  if (isKw(tokens[i], "CALL")) {
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed !== undefined) {
      targets.push(parsed.target.database !== undefined ? { database: parsed.target.database } : {});
      return parsed.nextIdx;
    }
    return undefined;
  }
  if (isKw(tokens[i], "LOCK") && (isKw(tokens[i + 1], "TABLES") || isKw(tokens[i + 1], "TABLE"))) {
    let k = i + 2;
    while (k < tokens.length) {
      const parsed = parseQualifiedIdent(tokens, k);
      if (parsed === undefined) break;
      targets.push(parsed.target);
      k = parsed.nextIdx;
      if (isKw(tokens[k], "AS") && isIdentToken(tokens[k + 1])) k += 2;
      if (isKw(tokens[k], "LOW_PRIORITY")) k++;
      if (isKw(tokens[k], "READ") || isKw(tokens[k], "WRITE")) k++;
      if (isKw(tokens[k], "LOCAL")) k++;
      if (tokens[k]?.kind !== "comma") break;
      k++;
    }
    return k;
  }
  if (
    isKw(tokens[i], "FLUSH") &&
    (isKw(tokens[i + 1], "TABLES") || isKw(tokens[i + 1], "TABLE")) &&
    !isKw(tokens[i + 2], "WITH") &&
    !isKw(tokens[i + 2], "FOR") &&
    tokens[i + 2]?.kind !== "semi"
  ) {
    return scanTableCommaList(tokens, i + 2, targets, scanNested);
  }
  return undefined;
}

/**
 * Process DDL, SHOW, USE, TRUNCATE, HANDLER, RENAME, LIKE, CALL, LOCK, FLUSH, and DESCRIBE/EXPLAIN keywords.
 */
export function handleStatementKeyword(
  tokens: SqlToken[],
  i: number,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
  state: { hasDynamicOrGlobal: boolean },
): number | undefined {
  const prev = i > 0 ? tokens[i - 1] : undefined;

  if (isKw(tokens[i], "CREATE") || isKw(tokens[i], "DROP") || isKw(tokens[i], "ALTER")) {
    return handleDdlKeyword(tokens, i, targets, scanNested);
  }
  if (isKw(tokens[i], "SHOW")) return handleShowCommand(tokens, i, targets, state);
  if (isKw(tokens[i], "USE")) {
    const next = tokens[i + 1];
    if (
      !isKw(prev, "IGNORE") &&
      !isKw(prev, "FORCE") &&
      !isKw(next, "INDEX") &&
      !isKw(next, "KEY") &&
      isTargetIdent(next)
    ) {
      targets.push({ database: next.value });
      return i + 2;
    }
    return undefined;
  }
  if (isKw(tokens[i], "TRUNCATE")) {
    const start = isKw(tokens[i + 1], "TABLE") ? i + 2 : i + 1;
    const parsed = parseQualifiedIdent(tokens, start);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }
  if (isKw(tokens[i], "HANDLER") || isKw(tokens[i], "REFERENCES")) {
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }
  const lockOrCallNext = handleLockOrCallKeyword(tokens, i, targets, scanNested);
  if (lockOrCallNext !== undefined) return lockOrCallNext;
  return handleRenameLikeExplain(tokens, i, targets);
}
