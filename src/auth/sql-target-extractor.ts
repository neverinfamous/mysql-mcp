/**
 * mysql-mcp - SQL Target Extractor
 *
 * Extracts database and table resource targets from SQL statements using
 * token-stream parsing for OAuth db:* / table:*:* scope enforcement.
 */

import {
  tokenizeSql,
  type SqlToken,
  type ResourceTarget,
  unquoteIdent,
  parseQualifiedName,
} from "./sql-lexer.js";
import {
  isKw,
  parseQualifiedIdent,
  scanTableCommaList,
} from "./sql-target-ddl.js";
import { handleStatementKeyword } from "./sql-target-statements.js";

export { type ResourceTarget, unquoteIdent, parseQualifiedName };

const DYNAMIC_SQL_KEYWORDS = new Set(["PREPARE", "EXECUTE", "DEALLOCATE"]);

const INSERT_MODIFIERS = new Set([
  "LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY", "IGNORE",
]);

const UPDATE_MODIFIERS = new Set(["LOW_PRIORITY", "IGNORE"]);

const NON_TABLE_FROM_FUNCTIONS = new Set([
  "EXTRACT", "TRIM", "SUBSTRING", "SUBSTR", "POSITION", "OVERLAY",
]);

function buildNonTableFromMask(tokens: SqlToken[]): Uint8Array {
  const mask = new Uint8Array(tokens.length);
  const parenStack: boolean[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "semi") {
      parenStack.length = 0;
    } else if (tok.kind === "lparen") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      parenStack.push(
        prev?.kind === "word" && NON_TABLE_FROM_FUNCTIONS.has(prev.upper),
      );
    } else if (tok.kind === "rparen") {
      if (parenStack.length > 0) parenStack.pop();
    } else if (
      isKw(tok, "FROM") &&
      parenStack.length > 0 &&
      parenStack[parenStack.length - 1] === true
    ) {
      mask[i] = 1;
    }
  }
  return mask;
}

function isOnDuplicateKeyUpdate(tokens: SqlToken[], idx: number): boolean {
  return (
    idx >= 3 &&
    isKw(tokens[idx - 3], "ON") &&
    isKw(tokens[idx - 2], "DUPLICATE") &&
    isKw(tokens[idx - 1], "KEY")
  );
}

function handleInsertOrIntoKeyword(
  tokens: SqlToken[],
  i: number,
  prev: SqlToken | undefined,
  targets: ResourceTarget[],
): number | undefined {
  if (
    (isKw(tokens[i], "INSERT") || isKw(tokens[i], "REPLACE")) &&
    !isKw(prev, "BEFORE") &&
    !isKw(prev, "AFTER") &&
    !isKw(prev, "FOR")
  ) {
    let k = i + 1;
    for (let tok = tokens[k]; tok?.kind === "word" && INSERT_MODIFIERS.has(tok.upper); tok = tokens[k]) {
      k++;
    }
    if (isKw(tokens[k], "INTO")) k++;
    const parsed = parseQualifiedIdent(tokens, k);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }

  if (isKw(tokens[i], "INTO") && !isKw(prev, "INSERT") && !isKw(prev, "REPLACE")) {
    let k = i + 1;
    const hasTableKw = isKw(tokens[k], "TABLE");
    if (hasTableKw) k++;
    if (isKw(tokens[k], "OUTFILE") || isKw(tokens[k], "DUMPFILE") || tokens[k]?.value === "@") {
      return undefined;
    }
    const parsed = parseQualifiedIdent(tokens, k);
    if (
      parsed !== undefined &&
      (hasTableKw || (!isKw(tokens[parsed.nextIdx], "FIELDS") && tokens[parsed.nextIdx]?.kind !== "comma"))
    ) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
  }
  return undefined;
}

function handleQueryDmlKeyword(
  tokens: SqlToken[],
  i: number,
  nonTableFromMask: Uint8Array,
  targets: ResourceTarget[],
  scanNested: (nestedTokens: SqlToken[], targets: ResourceTarget[]) => void,
): number | undefined {
  const prev = i > 0 ? tokens[i - 1] : undefined;

  if (isKw(tokens[i], "FROM") && nonTableFromMask[i] !== 1) {
    return scanTableCommaList(tokens, i + 1, targets, scanNested);
  }
  if (isKw(tokens[i], "JOIN") || isKw(tokens[i], "STRAIGHT_JOIN")) {
    return scanTableCommaList(tokens, i + 1, targets, scanNested);
  }
  if (isKw(tokens[i], "USING")) {
    const next = tokens[i + 1];
    if (next?.kind !== "lparen" && !isKw(next, "BTREE") && !isKw(next, "HASH") && !isKw(next, "RTREE")) {
      return scanTableCommaList(tokens, i + 1, targets, scanNested);
    }
    return undefined;
  }
  if (
    (isKw(tokens[i], "BEFORE") || isKw(tokens[i], "AFTER")) &&
    (isKw(tokens[i + 1], "INSERT") || isKw(tokens[i + 1], "UPDATE") || isKw(tokens[i + 1], "DELETE")) &&
    isKw(tokens[i + 2], "ON")
  ) {
    const parsed = parseQualifiedIdent(tokens, i + 3);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
    return undefined;
  }
  const insertOrIntoNext = handleInsertOrIntoKeyword(tokens, i, prev, targets);
  if (insertOrIntoNext !== undefined) return insertOrIntoNext;

  if (
    isKw(tokens[i], "UPDATE") &&
    !isOnDuplicateKeyUpdate(tokens, i) &&
    !isKw(prev, "ON") &&
    !isKw(prev, "BEFORE") &&
    !isKw(prev, "AFTER") &&
    !isKw(prev, "FOR")
  ) {
    let k = i + 1;
    for (let tok = tokens[k]; tok?.kind === "word" && UPDATE_MODIFIERS.has(tok.upper); tok = tokens[k]) {
      k++;
    }
    return scanTableCommaList(tokens, k, targets, scanNested);
  }
  if (
    isKw(tokens[i], "TABLE") &&
    prev?.kind !== "dot" &&
    !isKw(prev, "FROM") &&
    !isKw(prev, "JOIN") &&
    !isKw(prev, "AS") &&
    !isKw(prev, "FOR") &&
    !isKw(prev, "SHOW") &&
    !isKw(prev, "COLUMN")
  ) {
    const parsed = parseQualifiedIdent(tokens, i + 1);
    if (parsed !== undefined) {
      targets.push(parsed.target);
      return parsed.nextIdx;
    }
  }
  if (
    (isKw(tokens[i], "OPTIMIZE") ||
      isKw(tokens[i], "ANALYZE") ||
      isKw(tokens[i], "REPAIR") ||
      isKw(tokens[i], "CHECK") ||
      isKw(tokens[i], "CHECKSUM")) &&
    isKw(tokens[i + 1], "TABLE")
  ) {
    return scanTableCommaList(tokens, i + 2, targets, scanNested);
  }
  return undefined;
}

function scanTokens(
  tokens: SqlToken[],
  targets: ResourceTarget[],
  state: { hasDynamicOrGlobal: boolean },
): void {
  const nonTableFromMask = buildNonTableFromMask(tokens);
  const scanNested = (nestedTokens: SqlToken[], nestedTargets: ResourceTarget[]): void =>
    scanTokens(nestedTokens, nestedTargets, state);
  let i = 0;
  while (i < tokens.length) {
    const nextStmt = handleStatementKeyword(tokens, i, targets, scanNested, state);
    if (nextStmt !== undefined) {
      i = nextStmt;
      continue;
    }
    const nextDml = handleQueryDmlKeyword(tokens, i, nonTableFromMask, targets, scanNested);
    if (nextDml !== undefined) {
      i = nextDml;
      continue;
    }
    i++;
  }
}

/**
 * Extract table and database targets from a SQL query string using token parsing.
 */
export function extractSqlTargets(sql: string): {
  targets: ResourceTarget[];
  hasDynamicOrGlobal: boolean;
} {
  const tokens = tokenizeSql(sql);
  for (const tok of tokens) {
    if (tok.kind === "word" && DYNAMIC_SQL_KEYWORDS.has(tok.upper)) {
      return { targets: [], hasDynamicOrGlobal: true };
    }
  }

  const targets: ResourceTarget[] = [];
  const state = { hasDynamicOrGlobal: false };
  scanTokens(tokens, targets, state);

  const seen = new Set<string>();
  const deduped: ResourceTarget[] = [];
  for (const t of targets) {
    const key = `${t.database ?? ""}\0${t.table ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(t);
    }
  }
  return { targets: deduped, hasDynamicOrGlobal: state.hasDynamicOrGlobal };
}
