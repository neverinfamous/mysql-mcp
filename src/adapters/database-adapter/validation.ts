import { ValidationError } from "../../types/index.js";
import {
  DANGEROUS_QUERY_PATTERNS,
  READ_ONLY_KEYWORDS,
  WRITE_KEYWORDS,
} from "./constants.js";
import {
  POOLED_SESSION_STATE_KEYWORDS,
  TOP_LEVEL_WRITE_KEYWORDS,
  hasContentAfterTopLevelSemicolon,
  hasPooledSessionStateMutation,
  isCreateTemporaryTable,
} from "./sql-safety-helpers.js";

const READ_ONLY_LOCKING_RE =
  /\b(?:FOR\s+(?:UPDATE|SHARE)|LOCK\s+IN\s+SHARE\s+MODE)\b/i;
const ANALYZE_KW_RE = /\bANALYZE\b/i;
const DANGEROUS_PATTERN_REQUIRES_SEMI = DANGEROUS_QUERY_PATTERNS.map((p) =>
  p.source.includes(";"),
);

function isAllWhitespace(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 32) return false;
  }
  return true;
}

const WRITE_KEYWORD_SET: ReadonlySet<string> = new Set(WRITE_KEYWORDS);

interface LexedSqlResult {
  sanitized: string;
  strippedLeading: string;
  hasTrailingDashComment: boolean;
}

function getExecutableCommentBangAfterIndex(sql: string, idx: number): number {
  const c2 = sql[idx + 2];
  if (c2 === "!") {
    return idx + 3;
  }
  if ((c2 === "M" || c2 === "m") && sql[idx + 3] === "!") {
    return idx + 4;
  }
  return -1;
}

function isDashCommentStart(sql: string, idx: number): boolean {
  if (sql[idx] !== "-" || sql[idx + 1] !== "-") {
    return false;
  }
  if (idx + 2 >= sql.length) {
    return true;
  }
  const ch = sql[idx + 2] ?? "";
  const code = sql.charCodeAt(idx + 2);
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\f" ||
    ch === "\v" ||
    code < 32
  );
}

function consumeQuotedString(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "\\") {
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

function consumeBacktickIdent(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === "`") {
      if (sql[i + 1] === "`") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return sql.length;
}

function consumeLineToEnd(sql: string, start: number): {
  nextPos: number;
  trailingEmpty: boolean;
} {
  let i = start;
  let trailingEmpty = true;
  while (i < sql.length && sql[i] !== "\n" && sql[i] !== "\r") {
    const c = sql[i];
    if (c !== " " && c !== "\t") {
      trailingEmpty = false;
    }
    i++;
  }
  return { nextPos: i, trailingEmpty };
}

function handleBlockOrExecComment(
  sql: string,
  pos: number,
  execDepth: number,
): { nextPos: number; nextExecDepth: number } {
  const bangAfter = getExecutableCommentBangAfterIndex(sql, pos);
  if (bangAfter !== -1) {
    const nextDepth = execDepth + 1;
    if (nextDepth > 10) {
      throw new ValidationError("Query contains potentially dangerous patterns");
    }
    let bodyStart = bangAfter;
    while (bodyStart < sql.length) {
      const code = sql.charCodeAt(bodyStart);
      if (code < 48 || code > 57) break;
      bodyStart++;
    }
    return { nextPos: bodyStart, nextExecDepth: nextDepth };
  }

  const closeIdx = sql.indexOf("*/", pos + 2);
  if (closeIdx === -1) {
    throw new ValidationError("Query contains potentially dangerous patterns");
  }
  return { nextPos: closeIdx + 2, nextExecDepth: execDepth };
}

interface LexCursorState {
  sanitizedParts: string[] | null;
  unwrappedParts: string[] | null;
  sanitizedChunkStart: number;
  unwrappedChunkStart: number;
  hasTrailingDashComment: boolean;
  execDepth: number;
}

function appendCommentReplacement(
  sql: string,
  tokenStart: number,
  nextPos: number,
  needUnwrapped: boolean,
  state: LexCursorState,
): void {
  const sParts = (state.sanitizedParts ??= []);
  if (tokenStart > state.sanitizedChunkStart) {
    sParts.push(sql.slice(state.sanitizedChunkStart, tokenStart));
  }
  sParts.push(" ");
  state.sanitizedChunkStart = nextPos;
  if (needUnwrapped) {
    const uParts = (state.unwrappedParts ??= []);
    if (tokenStart > state.unwrappedChunkStart) {
      uParts.push(sql.slice(state.unwrappedChunkStart, tokenStart));
    }
    uParts.push(" ");
    state.unwrappedChunkStart = nextPos;
  }
}

/**
 * Single-pass state-machine SQL lexer.
 * Unwraps valid MySQL/MariaDB executable comments (`/*!` / `/*M!`), strips
 * standard comments (`-- `, `#`, `/* ... *\/`), and preserves literals accurately.
 * [INVARIANT]: Fails closed on unclosed comments or >10 nested `/*!` levels; substitutes `'__STR__'` / `` `__ID__` `` placeholders.
 */
function lexSqlSinglePass(
  sql: string,
  needUnwrapped = true,
): LexedSqlResult {
  const state: LexCursorState = {
    sanitizedParts: null,
    unwrappedParts: null,
    sanitizedChunkStart: 0,
    unwrappedChunkStart: 0,
    hasTrailingDashComment: false,
    execDepth: 0,
  };
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const code = sql.charCodeAt(i);

    if (code === 39 || code === 34 || code === 96) {
      const ch = sql[i] ?? "";
      const end = code === 96 ? consumeBacktickIdent(sql, i) : consumeQuotedString(sql, i, ch);
      const sParts = (state.sanitizedParts ??= []);
      if (i > state.sanitizedChunkStart) sParts.push(sql.slice(state.sanitizedChunkStart, i));
      sParts.push(code === 96 ? " `__ID__` " : " '__STR__' ");
      state.sanitizedChunkStart = end;
      i = end;
    } else if ((code === 45 && isDashCommentStart(sql, i)) || code === 35) {
      const res = consumeLineToEnd(sql, code === 35 ? i + 1 : i + 2);
      if (res.trailingEmpty) state.hasTrailingDashComment = true;
      appendCommentReplacement(sql, i, res.nextPos, needUnwrapped, state);
      i = res.nextPos;
    } else if (state.execDepth > 0 && code === 42 && sql.charCodeAt(i + 1) === 47) {
      state.execDepth--;
      appendCommentReplacement(sql, i, i + 2, needUnwrapped, state);
      i += 2;
    } else if (code === 47 && sql.charCodeAt(i + 1) === 42) {
      const res = handleBlockOrExecComment(sql, i, state.execDepth);
      state.execDepth = res.nextExecDepth;
      appendCommentReplacement(sql, i, res.nextPos, needUnwrapped, state);
      i = res.nextPos;
    } else {
      i++;
    }
  }

  if (state.execDepth > 0) {
    throw new ValidationError("Query contains potentially dangerous patterns");
  }

  const sanitized =
    state.sanitizedParts === null
      ? sql
      : (state.sanitizedParts.push(sql.slice(state.sanitizedChunkStart)), state.sanitizedParts.join(""));

  let strippedLeading = "";
  if (needUnwrapped) {
    const unwrapped =
      state.unwrappedParts === null
        ? sql
        : (state.unwrappedParts.push(sql.slice(state.unwrappedChunkStart)), state.unwrappedParts.join(""));
    strippedLeading = unwrapped.trimStart();
  }

  return {
    sanitized,
    strippedLeading,
    hasTrailingDashComment: state.hasTrailingDashComment,
  };
}

/**
 * Strip all leading whitespace and SQL comments (`--`, `#`, `/* ... *\/`),
 * after single-pass unwrapping of MySQL/MariaDB executable comments.
 */
export function stripLeadingSqlComments(sql: string): string {
  return lexSqlSinglePass(sql, true).strippedLeading;
}

/**
 * Strip comments, quoted string literals, and backtick identifiers via single-pass
 * lexing so downstream keyword scanners (e.g., LIMIT/OFFSET checks) cannot misread literals.
 */
export function sanitizeSqlForKeywordScan(sql: string): string {
  return lexSqlSinglePass(sql, false).sanitized;
}

const TOP_LEVEL_TOKEN_REGEX = /\(|\)|;|[A-Za-z_][A-Za-z0-9_]*|=/g;

function extractTopLevelTokens(sanitizedSql: string, maxTokens?: number): string[] {
  const tokens: string[] = [];
  let depth = 0;
  TOP_LEVEL_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = TOP_LEVEL_TOKEN_REGEX.exec(sanitizedSql)) !== null) {
    const tok = match[0];
    if (tok === "(") {
      depth++;
    } else if (tok === ")") {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      tokens.push(tok.toUpperCase());
      if (maxTokens !== undefined && tokens.length >= maxTokens) break;
    }
  }

  return tokens;
}

function extractFirstKeyword(sql: string): string {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const c = sql.charCodeAt(i);
    if (
      c === 32 ||
      c === 9 ||
      c === 10 ||
      c === 13 ||
      c === 12 ||
      c === 11 ||
      c === 40 ||
      (c > 127 && /\s/.test(sql[i] ?? ""))
    ) {
      i++;
    } else {
      break;
    }
  }
  const start = i;
  const maxEnd = Math.min(len, start + 32);
  while (i < maxEnd) {
    const c = sql.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      i++;
    } else {
      break;
    }
  }
  return i > start ? sql.slice(start, i).toUpperCase() : "";
}

function validateReadOnlyTopLevelTokens(
  firstKeyword: string,
  sanitizedSql: string,
  hasSemi: boolean,
): void {
  if (hasSemi && hasContentAfterTopLevelSemicolon(sanitizedSql)) {
    throw new ValidationError(
      "Query contains potentially dangerous patterns",
    );
  }

  if (firstKeyword === "WITH") {
    const topLevelTokens = extractTopLevelTokens(sanitizedSql);
    let hasReadTarget = false;
    for (const tok of topLevelTokens) {
      if (TOP_LEVEL_WRITE_KEYWORDS.has(tok)) {
        throw new ValidationError(
          `Read-only mode: ${tok} statements are not allowed`,
        );
      }
      if (tok === "SELECT" || tok === "TABLE" || tok === "VALUES") {
        hasReadTarget = true;
      }
    }
    if (!hasReadTarget) {
      throw new ValidationError(
        "Read-only mode: WITH statements must be followed by a SELECT query",
      );
    }
  } else if (
    // [INVARIANT]: DESCRIBE/DESC ANALYZE executes the target statement in MySQL and must enforce TOP_LEVEL_WRITE_KEYWORDS parity with EXPLAIN ANALYZE.
    (firstKeyword === "EXPLAIN" ||
      firstKeyword === "DESCRIBE" ||
      firstKeyword === "DESC") &&
    ANALYZE_KW_RE.test(sanitizedSql)
  ) {
    const topLevelTokens = extractTopLevelTokens(sanitizedSql);
    if (topLevelTokens.includes("ANALYZE")) {
      for (const tok of topLevelTokens) {
        if (TOP_LEVEL_WRITE_KEYWORDS.has(tok)) {
          throw new ValidationError(
            `Read-only mode: ${tok} statements are not allowed`,
          );
        }
      }
    }
  }
}

function enforceReadOnlyQuery(
  sanitizedSql: string,
  firstKeyword: string,
  hasSemi: boolean,
): void {

  if (WRITE_KEYWORD_SET.has(firstKeyword)) {
    throw new ValidationError(
      `Read-only mode: ${firstKeyword} statements are not allowed`,
    );
  }

  if (!firstKeyword || !READ_ONLY_KEYWORDS.has(firstKeyword)) {
    throw new ValidationError(
      `Read-only mode: ${firstKeyword || "unknown"} statements are not allowed`,
    );
  }

  if (
    firstKeyword === "WITH" ||
    firstKeyword === "EXPLAIN" ||
    firstKeyword === "DESCRIBE" ||
    firstKeyword === "DESC" ||
    hasSemi
  ) {
    validateReadOnlyTopLevelTokens(firstKeyword, sanitizedSql, hasSemi);
  }

  if (READ_ONLY_LOCKING_RE.test(sanitizedSql)) {
    throw new ValidationError(
      "Read-only mode: locking or file export clauses are not allowed",
    );
  }
}

/**
 * Validate query for safety (SQL injection prevention & read-only enforcement).
 */
export function validateSqlSafety(
  sql: string,
  isReadOnly: boolean,
  options?: { isStoredBody?: boolean },
): void {
  if (!sql || typeof sql !== "string") {
    throw new ValidationError("Query must be a non-empty string");
  }

  const { sanitized, hasTrailingDashComment } =
    lexSqlSinglePass(sql, false);

  if (isAllWhitespace(sanitized)) {
    throw new ValidationError("Query must be a non-empty string");
  }

  if (hasTrailingDashComment) {
    throw new ValidationError("Query contains potentially dangerous patterns");
  }

  const hasSemi = sanitized.includes(";");
  for (let i = 0; i < DANGEROUS_QUERY_PATTERNS.length; i++) {
    const pattern = DANGEROUS_QUERY_PATTERNS[i];
    if (!pattern || (!hasSemi && DANGEROUS_PATTERN_REQUIRES_SEMI[i])) continue;
    if (pattern.test(sanitized)) {
      throw new ValidationError(
        "Query contains potentially dangerous patterns",
      );
    }
  }

  const firstKeyword = extractFirstKeyword(sanitized);
  if (firstKeyword === "USE") {
    throw new ValidationError(
      "USE statements are not allowed on shared pooled connections; use database-qualified table names instead.",
    );
  }

  if (isReadOnly) {
    enforceReadOnlyQuery(sanitized, firstKeyword, hasSemi);
  }

  // [BOUNDARY]: isStoredBody intentionally bypasses semicolon and pooled session-state checks for stored DDL bodies only.
  if (!options?.isStoredBody) {
    if (!isReadOnly && hasSemi && hasContentAfterTopLevelSemicolon(sanitized)) {
      throw new ValidationError(
        "Multiple statements separated by semicolons are not allowed on pooled connections.",
      );
    }
    if (POOLED_SESSION_STATE_KEYWORDS.has(firstKeyword)) {
      throw new ValidationError(
        `${firstKeyword} statements are not allowed on shared pooled connections.`,
      );
    }
    if (firstKeyword === "CREATE" && isCreateTemporaryTable(extractTopLevelTokens(sanitized, 5))) {
      throw new ValidationError(
        "CREATE TEMPORARY TABLE statements are not allowed on shared pooled connections.",
      );
    }
    if (hasPooledSessionStateMutation(sanitized)) {
      throw new ValidationError(
        "Session-scoped user variable assignments (INTO @var, :=) and advisory locks are not allowed on shared pooled connections.",
      );
    }
  }
}
