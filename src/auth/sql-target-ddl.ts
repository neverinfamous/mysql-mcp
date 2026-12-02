/**
 * mysql-mcp - DDL / SHOW / Utility Statement SQL Target Parsers
 *
 * Token-stream helpers shared by sql-target-extractor for extracting
 * database and table targets from DDL, SHOW, RENAME, DESCRIBE, and EXPLAIN.
 */

import type { ResourceTarget, SqlToken } from "./sql-lexer.js";

const CLAUSE_STOP_WORDS = new Set([
  "WHERE", "ON", "USING", "SET", "VALUES", "VALUE", "SELECT", "WITH",
  "ORDER", "GROUP", "HAVING", "LIMIT", "OFFSET", "FOR", "LOCK", "INTO",
  "UNION", "EXCEPT", "INTERSECT", "WINDOW", "PARTITION", "AS", "JOIN",
  "INNER", "LEFT", "RIGHT", "CROSS", "NATURAL", "STRAIGHT_JOIN",
  "FORCE", "USE", "IGNORE", "DUPLICATE", "LATERAL", "IF", "NOT", "EXISTS",
  "FROM", "TO", "LIKE", "RENAME", "READ", "WRITE", "LOW_PRIORITY", "LOCAL",
]);

const MODIFIER_STOP_WORDS = new Set([
  ...CLAUSE_STOP_WORDS,
  "THEN", "WHEN", "ELSE", "END", "AND", "OR", "XOR", "RETURNING",
]);

const NON_TABLE_EXPLAIN_TARGETS = new Set([
  "SELECT", "TABLE", "VALUES", "WITH", "INSERT", "UPDATE", "DELETE",
  "REPLACE", "SHOW", "FOR", "SET",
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

export function skipParenGroup(tokens: SqlToken[], startIdx: number): number {
  if (tokens[startIdx]?.kind !== "lparen") return startIdx;
  let depth = 1;
  let i = startIdx + 1;
  while (i < tokens.length && depth > 0) {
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
  if (!isTargetIdent(first)) return undefined;
  const second = tokens[idx + 2];
  if (tokens[idx + 1]?.kind === "dot" && isIdentToken(second)) {
    return {
      target: { database: first.value, table: second.value },
      nextIdx: idx + 3,
    };
  }
  return { target: { table: first.value }, nextIdx: idx + 1 };
}

function skipIndexHints(tokens: SqlToken[], startIdx: number): number {
  let i = startIdx + 2;
  if (isKw(tokens[i], "FOR")) {
    i++;
    if (isKw(tokens[i], "JOIN")) {
      i++;
    } else if (
      (isKw(tokens[i], "ORDER") || isKw(tokens[i], "GROUP")) &&
      isKw(tokens[i + 1], "BY")
    ) {
      i += 2;
    }
  }
  if (tokens[i]?.kind === "lparen") i = skipParenGroup(tokens, i);
  return i;
}

function skipTableModifiers(tokens: SqlToken[], startIdx: number): number {
  let i = startIdx;
  while (i < tokens.length) {
    if (isKw(tokens[i], "PARTITION") && tokens[i + 1]?.kind === "lparen") {
      i = skipParenGroup(tokens, i + 1);
      continue;
    }
    if (isKw(tokens[i], "AS") && isIdentToken(tokens[i + 1])) {
      i += 2;
      if (tokens[i]?.kind === "lparen") i = skipParenGroup(tokens, i);
      continue;
    }
    const cur = tokens[i];
    if (
      cur !== undefined &&
      isIdentToken(cur) &&
      !(cur.kind === "word" && MODIFIER_STOP_WORDS.has(cur.upper))
    ) {
      i++;
      if (tokens[i]?.kind === "lparen") i = skipParenGroup(tokens, i);
      continue;
    }
    if (
      (isKw(cur, "USE") || isKw(cur, "IGNORE") || isKw(cur, "FORCE")) &&
      (isKw(tokens[i + 1], "INDEX") || isKw(tokens[i + 1], "KEY"))
    ) {
      i = skipIndexHints(tokens, i);
      continue;
    }
    break;
  }
  return i;
}

export function scanTableCommaList(
  tokens: SqlToken[],
  startIdx: number,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
): number {
  let i = startIdx;
  while (i < tokens.length) {
    if (isKw(tokens[i], "LATERAL")) i++;
    const curTok = tokens[i];
    if (curTok?.kind === "lparen") {
      const end = skipParenGroup(tokens, i);
      scanNested(tokens.slice(i + 1, end - 1), targets);
      i = end;
    } else if (isIdentToken(curTok) && tokens[i + 1]?.kind === "lparen") {
      const end = skipParenGroup(tokens, i + 1);
      scanNested(tokens.slice(i + 2, end - 1), targets);
      i = end;
    } else {
      const parsed = parseQualifiedIdent(tokens, i);
      if (parsed === undefined) break;
      targets.push(parsed.target);
      i = parsed.nextIdx;
    }
    i = skipTableModifiers(tokens, i);
    if (tokens[i]?.kind !== "comma") break;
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

function handleShowCommand(
  tokens: SqlToken[],
  idx: number,
  targets: ResourceTarget[],
): number {
  let i = idx + 1;
  if (isKw(tokens[i], "FULL") || isKw(tokens[i], "EXTENDED")) i++;

  if (isKw(tokens[i], "CREATE")) {
    i++;
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed === undefined) return idx + 1;
    if (isKw(tokens[i], "TABLE") || isKw(tokens[i], "VIEW")) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    if (
      isKw(tokens[i], "DATABASE") ||
      isKw(tokens[i], "SCHEMA") ||
      isKw(tokens[i], "TRIGGER") ||
      isKw(tokens[i], "EVENT")
    ) {
      const db =
        parsed.target.database ??
        (isKw(tokens[i], "DATABASE") || isKw(tokens[i], "SCHEMA")
          ? parsed.target.table
          : undefined);
      if (db !== undefined) targets.push({ database: db });
      return parsed.nextIdx;
    }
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
      if (tbl === undefined) return idx + 1;
      i = tbl.nextIdx;
      const nextDbTok = tokens[i + 1];
      if ((isKw(tokens[i], "FROM") || isKw(tokens[i], "IN")) && isTargetIdent(nextDbTok)) {
        targets.push({ database: nextDbTok.value, table: tbl.target.table ?? tbl.target.database ?? "" });
        return i + 2;
      }
      targets.push(tbl.target);
      return i;
    }
    return idx + 1;
  }

  if (isKw(tokens[i], "OPEN") && isKw(tokens[i + 1], "TABLES")) i += 2;
  else if (isKw(tokens[i], "TABLE") && isKw(tokens[i + 1], "STATUS")) i += 2;
  else if (isKw(tokens[i], "TABLES") || isKw(tokens[i], "TRIGGERS") || isKw(tokens[i], "EVENTS")) i++;
  else return idx + 1;

  const dbTok = tokens[i + 1];
  if ((isKw(tokens[i], "FROM") || isKw(tokens[i], "IN")) && isTargetIdent(dbTok)) {
    targets.push({ database: dbTok.value });
    return i + 2;
  }
  return i;
}

function handleDdlKeyword(
  tokens: SqlToken[],
  idx: number,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
): number | undefined {
  let i = idx + 1;
  if (isKw(tokens[idx], "CREATE") && isKw(tokens[i], "OR") && isKw(tokens[i + 1], "REPLACE")) i += 2;
  if (isKw(tokens[i], "TEMPORARY")) i++;
  if (isKw(tokens[i], "ONLINE") || isKw(tokens[i], "OFFLINE")) i++;
  if (isKw(tokens[i], "UNIQUE") || isKw(tokens[i], "FULLTEXT") || isKw(tokens[i], "SPATIAL")) i++;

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
    while (i < tokens.length && tokens[i]?.kind !== "semi") {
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
    if (isDrop) return scanTableCommaList(tokens, i, targets, scanNested);
    const parsed = parseQualifiedIdent(tokens, i);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }

  if (isKw(tokens[i], "TRIGGER") || isKw(tokens[i], "EVENT")) {
    i = skipOptionalIfExists(tokens, i + 1);
    const parsed = parseQualifiedIdent(tokens, i);
    if (parsed !== undefined) {
      if (parsed.target.database !== undefined) targets.push({ database: parsed.target.database });
      return parsed.nextIdx;
    }
  }
  return undefined;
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

/**
 * Process DDL, SHOW, USE, TRUNCATE, HANDLER, RENAME, LIKE, and DESCRIBE/EXPLAIN keywords.
 */
export function handleStatementKeyword(
  tokens: SqlToken[],
  i: number,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
): number | undefined {
  const prev = i > 0 ? tokens[i - 1] : undefined;

  if (isKw(tokens[i], "CREATE") || isKw(tokens[i], "DROP") || isKw(tokens[i], "ALTER")) {
    return handleDdlKeyword(tokens, i, targets, scanNested);
  }
  if (isKw(tokens[i], "SHOW")) return handleShowCommand(tokens, i, targets);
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
  return handleRenameLikeExplain(tokens, i, targets);
}
