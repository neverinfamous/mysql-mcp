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
  isIdentToken,
  isKw,
  parseQualifiedIdent,
  scanTableCommaList,
  type ScanNestedFn,
} from "./sql-target-ddl.js";
import { handleStatementKeyword } from "./sql-target-statements.js";

export { type ResourceTarget, type SqlToken, tokenizeSql, unquoteIdent, parseQualifiedName };

const DYNAMIC_SQL_KEYWORDS = new Set(["PREPARE", "EXECUTE", "DEALLOCATE"]);

const INSERT_MODIFIERS = new Set([
  "LOW_PRIORITY", "DELAYED", "HIGH_PRIORITY", "IGNORE",
]);

const UPDATE_MODIFIERS = new Set(["LOW_PRIORITY", "IGNORE"]);

const NON_TABLE_FROM_FUNCTIONS = new Set([
  "EXTRACT", "TRIM", "SUBSTRING", "SUBSTR", "POSITION", "OVERLAY",
]);

interface SqlTokenAnalysis {
  hasDynamicSql: boolean;
  nonTableFromMask: Uint8Array;
  parenClose: Int32Array;
}

const EMPTY_UINT8 = new Uint8Array(0);
const EMPTY_INT32 = new Int32Array(0);

function analyzeTokens(tokens: SqlToken[]): SqlTokenAnalysis {
  const len = tokens.length;
  let nonTableFromMask: Uint8Array | null = null;
  let parenClose: Int32Array | null = null;
  const parenMaskStack: boolean[] = [];
  const parenIdxStack: number[] = [];

  for (let i = 0; i < len; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "word" && DYNAMIC_SQL_KEYWORDS.has(tok.upper)) {
      return {
        hasDynamicSql: true,
        nonTableFromMask: EMPTY_UINT8,
        parenClose: EMPTY_INT32,
      };
    }
    if (
      (tok.kind === "word" && tok.upper === "LOAD_FILE" && tokens[i + 1]?.kind === "lparen") ||
      (isKw(tok, "LOAD") && (isKw(tokens[i + 1], "DATA") || isKw(tokens[i + 1], "XML"))) ||
      (isKw(tok, "INTO") && (isKw(tokens[i + 1], "OUTFILE") || isKw(tokens[i + 1], "DUMPFILE")))
    ) {
      return {
        hasDynamicSql: true,
        nonTableFromMask: EMPTY_UINT8,
        parenClose: EMPTY_INT32,
      };
    }
    if (tok.kind === "semi") {
      parenMaskStack.length = 0;
      parenIdxStack.length = 0;
    } else if (tok.kind === "lparen") {
      if (parenClose === null) {
        nonTableFromMask = new Uint8Array(len);
        parenClose = new Int32Array(len).fill(-1);
      }
      const prev = i > 0 ? tokens[i - 1] : undefined;
      parenMaskStack.push(
        prev?.kind === "word" && NON_TABLE_FROM_FUNCTIONS.has(prev.upper),
      );
      parenIdxStack.push(i);
    } else if (tok.kind === "rparen") {
      if (parenMaskStack.length > 0) parenMaskStack.pop();
      const openIdx = parenIdxStack.pop();
      if (openIdx !== undefined && parenClose !== null) parenClose[openIdx] = i;
    } else if (
      nonTableFromMask !== null &&
      isKw(tok, "FROM") &&
      parenMaskStack.length > 0 &&
      parenMaskStack[parenMaskStack.length - 1] === true
    ) {
      nonTableFromMask[i] = 1;
    }
  }
  return {
    hasDynamicSql: false,
    nonTableFromMask: nonTableFromMask ?? EMPTY_UINT8,
    parenClose: parenClose ?? EMPTY_INT32,
  };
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
    if (isKw(prev, "INDEX") && isKw(tokens[i + 1], "CACHE")) {
      return undefined;
    }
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

function handleTableMaintenanceKeyword(
  tokens: SqlToken[],
  i: number,
  prev: SqlToken | undefined,
  endIdx: number,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  scanNested: ScanNestedFn,
): number | undefined {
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
    isKw(tokens[i], "LOAD") &&
    isKw(tokens[i + 1], "INDEX") &&
    isKw(tokens[i + 2], "INTO") &&
    isKw(tokens[i + 3], "CACHE")
  ) {
    return scanTableCommaList(tokens, i + 4, endIdx, parenClose, targets, scanNested);
  }
  if (
    isKw(tokens[i], "OPTIMIZE") ||
    isKw(tokens[i], "ANALYZE") ||
    isKw(tokens[i], "REPAIR") ||
    isKw(tokens[i], "CHECK") ||
    isKw(tokens[i], "CHECKSUM")
  ) {
    let k = i + 1;
    while (isKw(tokens[k], "LOCAL") || isKw(tokens[k], "NO_WRITE_TO_BINLOG")) {
      k++;
    }
    if (isKw(tokens[k], "TABLE")) {
      return scanTableCommaList(tokens, k + 1, endIdx, parenClose, targets, scanNested);
    }
  }
  if (isKw(tokens[i], "CACHE") && isKw(tokens[i + 1], "INDEX")) {
    return scanTableCommaList(tokens, i + 2, endIdx, parenClose, targets, scanNested);
  }
  return undefined;
}

function handleQueryDmlKeyword(
  tokens: SqlToken[],
  i: number,
  startIdx: number,
  endIdx: number,
  nonTableFromMask: Uint8Array,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  scanNested: ScanNestedFn,
): number | undefined {
  const prev = i > startIdx ? tokens[i - 1] : undefined;

  if (isKw(tokens[i], "FROM") && nonTableFromMask[i] !== 1) {
    return scanTableCommaList(tokens, i + 1, endIdx, parenClose, targets, scanNested);
  }
  if (isKw(tokens[i], "JOIN") || isKw(tokens[i], "STRAIGHT_JOIN")) {
    return scanTableCommaList(tokens, i + 1, endIdx, parenClose, targets, scanNested);
  }
  if (isKw(tokens[i], "USING")) {
    const next = i + 1 < endIdx ? tokens[i + 1] : undefined;
    if (next?.kind !== "lparen" && !isKw(next, "BTREE") && !isKw(next, "HASH") && !isKw(next, "RTREE")) {
      return scanTableCommaList(tokens, i + 1, endIdx, parenClose, targets, scanNested);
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
    return scanTableCommaList(tokens, k, endIdx, parenClose, targets, scanNested);
  }
  return handleTableMaintenanceKeyword(tokens, i, prev, endIdx, parenClose, targets, scanNested);
}

function scanTokenRange(
  tokens: SqlToken[],
  startIdx: number,
  endIdx: number,
  nonTableFromMask: Uint8Array,
  parenClose: Int32Array,
  targets: ResourceTarget[],
  state: { hasDynamicOrGlobal: boolean },
): void {
  const scanNested: ScanNestedFn = (nestedStart, nestedEnd, nestedTargets): void =>
    scanTokenRange(tokens, nestedStart, nestedEnd, nonTableFromMask, parenClose, nestedTargets, state);
  let i = startIdx;
  while (i < endIdx) {
    const curTok = tokens[i];
    if (curTok?.kind === "word") {
      const nextStmt = handleStatementKeyword(
        tokens,
        i,
        startIdx,
        endIdx,
        parenClose,
        targets,
        scanNested,
        state,
      );
      if (nextStmt !== undefined) {
        i = nextStmt;
        continue;
      }
      const nextDml = handleQueryDmlKeyword(
        tokens,
        i,
        startIdx,
        endIdx,
        nonTableFromMask,
        parenClose,
        targets,
        scanNested,
      );
      if (nextDml !== undefined) {
        i = nextDml;
        continue;
      }
    }
    const dbTok = tokens[i];
    const dotTok = tokens[i + 1];
    const fnTok = tokens[i + 2];
    const lparenTok = tokens[i + 3];
    const prevIsDot = i > startIdx && tokens[i - 1]?.kind === "dot";
    if (
      !prevIsDot &&
      isIdentToken(dbTok) &&
      dotTok?.kind === "dot" &&
      isIdentToken(fnTok) &&
      lparenTok?.kind === "lparen"
    ) {
      targets.push({ database: dbTok.value });
      i += 3;
      continue;
    }
    i++;
  }
}

interface SqlTargetExtractionResult {
  readonly targets: readonly ResourceTarget[];
  readonly hasDynamicOrGlobal: boolean;
}

const MAX_TARGET_EXTRACT_CACHE = 256;
const MAX_CACHED_SQL_LEN = 4096;
const sqlTargetCache = new Map<string, SqlTargetExtractionResult>();

function computeSqlTargets(sql: string): SqlTargetExtractionResult {
  const tokens = tokenizeSql(sql);
  const { hasDynamicSql, nonTableFromMask, parenClose } = analyzeTokens(tokens);

  const targets: ResourceTarget[] = [];
  const state = { hasDynamicOrGlobal: hasDynamicSql };
  scanTokenRange(tokens, 0, tokens.length, nonTableFromMask, parenClose, targets, state);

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

/**
 * Extract table and database targets from a SQL query string using token parsing.
 */
export function extractSqlTargets(sql: string): SqlTargetExtractionResult {
  if (sql.length > MAX_CACHED_SQL_LEN) {
    return computeSqlTargets(sql);
  }
  const cached = sqlTargetCache.get(sql);
  if (cached !== undefined) {
    sqlTargetCache.delete(sql);
    sqlTargetCache.set(sql, cached);
    return cached;
  }
  const computed = computeSqlTargets(sql);
  if (sqlTargetCache.size >= MAX_TARGET_EXTRACT_CACHE) {
    const oldest = sqlTargetCache.keys().next().value;
    if (oldest !== undefined) sqlTargetCache.delete(oldest);
  }
  sqlTargetCache.set(sql, computed);
  return computed;
}
