/**
 * mysql-mcp - DDL / SHOW / Utility Statement SQL Target Parsers
 *
 * Token-stream helpers shared by sql-target-extractor for extracting
 * database and table targets from DDL, SHOW, RENAME, DESCRIBE, and EXPLAIN.
 */

import type { ResourceTarget, SqlToken } from "./sql-lexer.js";

const CLAUSE_STOP_WORDS = new Set([
  "WHERE", "ON", "USING", "SET", "VALUES", "SELECT", "WITH",
  "ORDER", "GROUP", "HAVING", "LIMIT", "FOR", "LOCK", "INTO",
  "UNION", "EXCEPT", "INTERSECT", "WINDOW", "PARTITION", "AS", "JOIN",
  "INNER", "LEFT", "RIGHT", "CROSS", "NATURAL", "STRAIGHT_JOIN",
  "FORCE", "USE", "IGNORE", "LATERAL", "IF", "NOT", "EXISTS",
  "FROM", "TO", "LIKE", "RENAME", "READ", "WRITE", "LOW_PRIORITY",
]);

const MODIFIER_STOP_WORDS = new Set([
  ...CLAUSE_STOP_WORDS,
  "THEN", "WHEN", "ELSE", "END", "AND", "OR", "XOR", "RETURNING",
]);

export function isIdentToken(tok: SqlToken | undefined): tok is SqlToken {
  if (tok === undefined) return false;
  return tok.kind === "word" || tok.kind === "quotedId" || tok.kind === "dquote";
}

export function isKw(tok: SqlToken | undefined, kw: string): boolean {
  return tok?.kind === "word" && tok.upper === kw;
}

export function isTargetIdent(tok: SqlToken | undefined): tok is SqlToken {
  if (!isIdentToken(tok)) return false;
  if (tok.kind === "word" && CLAUSE_STOP_WORDS.has(tok.upper)) return false;
  return true;
}

export type ScanNestedFn = (
  nestedStart: number,
  nestedEnd: number,
  targets: ResourceTarget[],
) => void;

export function skipParenGroup(
  tokens: SqlToken[],
  startIdx: number,
  parenClose?: Int32Array,
  endIdx = tokens.length,
): number {
  if (tokens[startIdx]?.kind !== "lparen" || startIdx >= endIdx) return startIdx;
  if (parenClose !== undefined) {
    const closeIdx = parenClose[startIdx];
    if (closeIdx !== undefined && closeIdx >= 0 && closeIdx < endIdx) {
      return closeIdx + 1;
    }
  }
  let depth = 1;
  let i = startIdx + 1;
  while (i < endIdx && depth > 0) {
    if (tokens[i]?.kind === "lparen") depth++;
    else if (tokens[i]?.kind === "rparen") depth--;
    i++;
  }
  return i;
}

export function parseQualifiedIdent(
  tokens: SqlToken[],
  idx: number,
): { target: ResourceTarget; nextIdx: number } | undefined {
  const first = tokens[idx];
  if (!isIdentToken(first)) return undefined;
  const second = tokens[idx + 2];
  if (tokens[idx + 1]?.kind === "dot" && isIdentToken(second)) {
    return {
      target: { database: first.value, table: second.value },
      nextIdx: idx + 3,
    };
  }
  if (!isTargetIdent(first)) return undefined;
  return { target: { table: first.value }, nextIdx: idx + 1 };
}

function skipIndexHints(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
  parenClose: Int32Array,
): number {
  let i = startIdx + 2;
  if (i < endIdx && isKw(tokens[i], "FOR")) {
    i++;
    if (i < endIdx && isKw(tokens[i], "JOIN")) {
      i++;
    } else if (
      i + 1 < endIdx &&
      (isKw(tokens[i], "ORDER") || isKw(tokens[i], "GROUP")) &&
      isKw(tokens[i + 1], "BY")
    ) {
      i += 2;
    }
  }
  if (i < endIdx && tokens[i]?.kind === "lparen") {
    i = skipParenGroup(tokens, i, parenClose, endIdx);
  }
  return i;
}

function skipTableModifiers(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
  parenClose: Int32Array,
): number {
  let i = startIdx;
  while (i < endIdx) {
    if (isKw(tokens[i], "PARTITION") && i + 1 < endIdx && tokens[i + 1]?.kind === "lparen") {
      i = skipParenGroup(tokens, i + 1, parenClose, endIdx);
      continue;
    }
    if (isKw(tokens[i], "AS") && i + 1 < endIdx && isIdentToken(tokens[i + 1])) {
      i += 2;
      if (i < endIdx && tokens[i]?.kind === "lparen") {
        i = skipParenGroup(tokens, i, parenClose, endIdx);
      }
      continue;
    }
    const cur = tokens[i];
    if (
      cur !== undefined &&
      isIdentToken(cur) &&
      !(cur.kind === "word" && MODIFIER_STOP_WORDS.has(cur.upper))
    ) {
      i++;
      if (i < endIdx && tokens[i]?.kind === "lparen") {
        i = skipParenGroup(tokens, i, parenClose, endIdx);
      }
      continue;
    }
    if (
      i + 1 < endIdx &&
      (isKw(cur, "USE") || isKw(cur, "IGNORE") || isKw(cur, "FORCE")) &&
      (isKw(tokens[i + 1], "INDEX") || isKw(tokens[i + 1], "KEY"))
    ) {
      i = skipIndexHints(tokens, i, endIdx, parenClose);
      continue;
    }
    if (isKw(cur, "IGNORE") && isKw(tokens[i + 1], "LEAVES")) {
      i += 2;
      continue;
    }
    break;
  }
  return i;
}

const SUBQUERY_START_KW = new Set(["SELECT", "WITH", "VALUES", "SHOW", "TABLE"]);

function scanParenTableGroup(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  scanNested: ScanNestedFn,
): void {
  let k = startIdx;
  while (k < endIdx && tokens[k]?.kind === "lparen") k++;
  const firstTok = k < endIdx ? tokens[k] : undefined;
  if (firstTok?.kind === "word" && SUBQUERY_START_KW.has(firstTok.upper)) {
    scanNested(startIdx, endIdx, targets);
    return;
  }
  const next = scanTableCommaList(tokens, startIdx, endIdx, parenClose, targets, scanNested);
  if (next < endIdx) {
    scanNested(next, endIdx, targets);
  }
}

export function scanTableCommaList(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  scanNested: ScanNestedFn,
): number {
  let i = startIdx;
  while (i < endIdx) {
    if (isKw(tokens[i], "LATERAL")) i++;
    if (i >= endIdx) break;
    const curTok = tokens[i];
    if (curTok?.kind === "lparen") {
      const end = skipParenGroup(tokens, i, parenClose, endIdx);
      const sliceEnd = tokens[end - 1]?.kind === "rparen" ? end - 1 : end;
      scanParenTableGroup(tokens, i + 1, sliceEnd, parenClose, targets, scanNested);
      i = end;
    } else if (isIdentToken(curTok) && i + 1 < endIdx && tokens[i + 1]?.kind === "lparen") {
      const end = skipParenGroup(tokens, i + 1, parenClose, endIdx);
      const sliceEnd = tokens[end - 1]?.kind === "rparen" ? end - 1 : end;
      scanNested(i + 2, sliceEnd, targets);
      i = end;
    } else {
      const parsed = parseQualifiedIdent(tokens, i);
      if (parsed === undefined || parsed.nextIdx > endIdx) break;
      targets.push(parsed.target);
      i = parsed.nextIdx;
    }
    i = skipTableModifiers(tokens, i, endIdx, parenClose);
    if (i >= endIdx || tokens[i]?.kind !== "comma") break;
    i++;
  }
  return i;
}

function skipOptionalIfExists(tokens: SqlToken[], startIdx: number): number {
  if (isKw(tokens[startIdx], "IF") && isKw(tokens[startIdx + 1], "NOT") && isKw(tokens[startIdx + 2], "EXISTS")) {
    return startIdx + 3;
  }
  if (isKw(tokens[startIdx], "IF") && isKw(tokens[startIdx + 1], "EXISTS")) {
    return startIdx + 2;
  }
  return startIdx;
}

function skipDefinerValue(tokens: SqlToken[], idx: number): number {
  let i = idx;
  if (!isIdentToken(tokens[i]) && tokens[i]?.kind !== "string") return i;
  i++;
  if (tokens[i]?.value === "@" && (isIdentToken(tokens[i + 1]) || tokens[i + 1]?.kind === "string")) {
    return i + 2;
  }
  if (tokens[i]?.kind === "lparen" && tokens[i + 1]?.kind === "rparen") {
    return i + 2;
  }
  return i;
}

function skipCreateModifiers(tokens: SqlToken[], startIdx: number, isCreate: boolean): number {
  let i = startIdx;
  if (isCreate && isKw(tokens[i], "OR") && isKw(tokens[i + 1], "REPLACE")) i += 2;
  while (i < tokens.length) {
    if (
      isKw(tokens[i], "TEMPORARY") ||
      isKw(tokens[i], "AGGREGATE") ||
      isKw(tokens[i], "ONLINE") ||
      isKw(tokens[i], "OFFLINE") ||
      isKw(tokens[i], "UNIQUE") ||
      isKw(tokens[i], "FULLTEXT") ||
      isKw(tokens[i], "SPATIAL")
    ) {
      i++;
      continue;
    }
    if (isKw(tokens[i], "ALGORITHM") && tokens[i + 1]?.value === "=") {
      i += isIdentToken(tokens[i + 2]) ? 3 : 2;
      continue;
    }
    if (isKw(tokens[i], "DEFINER") && tokens[i + 1]?.value === "=") {
      i = skipDefinerValue(tokens, i + 2);
      continue;
    }
    if (isKw(tokens[i], "SQL") && isKw(tokens[i + 1], "SECURITY")) {
      i += isKw(tokens[i + 2], "DEFINER") || isKw(tokens[i + 2], "INVOKER") ? 3 : 2;
      continue;
    }
    break;
  }
  return i;
}

export function handleDdlKeyword(
  tokens: SqlToken[],
  idx: number,
  endIdx: number,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  scanNested: ScanNestedFn,
): number | undefined {
  const isCreate = isKw(tokens[idx], "CREATE");
  let i = skipCreateModifiers(tokens, idx + 1, isCreate);

  if (isKw(tokens[i], "DATABASE") || isKw(tokens[i], "SCHEMA")) {
    i = skipOptionalIfExists(tokens, i + 1);
    const dbIdent = tokens[i];
    if (isTargetIdent(dbIdent)) {
      targets.push({ database: dbIdent.value });
      return i + 1;
    }
    return undefined;
  }

  if (isKw(tokens[i], "INDEX")) {
    i = skipOptionalIfExists(tokens, i + 1);
    while (i < endIdx && tokens[i]?.kind !== "semi") {
      if (isKw(tokens[i], "ON")) {
        const parsed = parseQualifiedIdent(tokens, i + 1);
        if (parsed !== undefined) targets.push(parsed.target);
        return parsed?.nextIdx ?? i + 1;
      }
      i++;
    }
    return undefined;
  }

  if (isKw(tokens[i], "TABLE") || isKw(tokens[i], "VIEW")) {
    const isDrop = isKw(tokens[idx], "DROP");
    i = skipOptionalIfExists(tokens, i + 1);
    if (isDrop) return scanTableCommaList(tokens, i, endIdx, parenClose, targets, scanNested);
    const parsed = parseQualifiedIdent(tokens, i);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }

  if (
    isKw(tokens[i], "TRIGGER") ||
    isKw(tokens[i], "EVENT") ||
    isKw(tokens[i], "PROCEDURE") ||
    isKw(tokens[i], "FUNCTION")
  ) {
    i = skipOptionalIfExists(tokens, i + 1);
    const parsed = parseQualifiedIdent(tokens, i);
    if (parsed !== undefined) {
      targets.push(parsed.target.database !== undefined ? { database: parsed.target.database } : {});
      return parsed.nextIdx;
    }
  }
  return undefined;
}
