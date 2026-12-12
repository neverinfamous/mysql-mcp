/**
 * mysql-mcp - SQL Lexer for OAuth Target Extraction
 *
 * Tokenizes SQL into keywords, unquoted Unicode identifiers, backticked
 * identifiers, quoted literals/ANSI identifiers, and punctuation while stripping
 * comments (except inside MySQL /*! conditional comments, which MySQL executes).
 */

export type SqlTokenKind =
  | "word"
  | "quotedId"
  | "dquote"
  | "string"
  | "dot"
  | "comma"
  | "lparen"
  | "rparen"
  | "semi"
  | "other";

export interface SqlToken {
  kind: SqlTokenKind;
  value: string;
  upper: string;
}

const IDENT_CHAR_RE = /[\p{L}\p{N}_$]/u;
const SINGLE_CHAR_KINDS: Record<string, SqlTokenKind> = {
  ".": "dot",
  ",": "comma",
  "(": "lparen",
  ")": "rparen",
  ";": "semi",
};

function flushChunk(
  sql: string,
  chunks: string[] | null,
  chunkStart: number,
  endIdx: number,
  append?: string,
): string[] {
  const out = chunks ?? [];
  if (endIdx > chunkStart) out.push(sql.slice(chunkStart, endIdx));
  if (append !== undefined) out.push(append);
  return out;
}

function readQuoted(
  sql: string,
  startIdx: number,
  quote: string,
  skipValue = false,
): { value: string; nextIdx: number } {
  const len = sql.length;
  let i = startIdx + 1;
  let chunkStart = i;
  let chunks: string[] | null = null;
  while (i < len) {
    const ch = sql.charAt(i);
    if (ch === "\\" && quote !== "`") {
      if (!skipValue) {
        chunks = flushChunk(sql, chunks, chunkStart, i, sql.slice(i, i + 2));
        chunkStart = i + 2;
      }
      i += 2;
      continue;
    }
    if (ch === quote && i + 1 < len && sql.charAt(i + 1) === quote) {
      if (!skipValue) {
        chunks = flushChunk(sql, chunks, chunkStart, i, quote);
        chunkStart = i + 2;
      }
      i += 2;
      continue;
    }
    if (ch === quote) {
      i++;
      break;
    }
    i++;
  }
  const endPos = i > startIdx + 1 && sql.charAt(i - 1) === quote ? i - 1 : i;
  if (skipValue) {
    return { value: "", nextIdx: i };
  }
  if (chunks === null) {
    return { value: sql.slice(chunkStart, endPos), nextIdx: i };
  }
  chunks = flushChunk(sql, chunks, chunkStart, endPos);
  return { value: chunks.join(""), nextIdx: i };
}

function skipLineComment(sql: string, startIdx: number): number {
  const len = sql.length;
  let i = startIdx;
  while (i < len) {
    const ch = sql.charAt(i);
    if (ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      return i + 1;
    }
    i++;
  }
  return len;
}

// [INVARIANT]: Tokenize inside MySQL /*! and MariaDB /*M! conditional comments so hidden DDL/table targets cannot bypass OAuth scope checks.
function skipBlockCommentOrVersioned(
  sql: string,
  startIdx: number,
): { nextIdx: number; conditionalDepthDelta: number } {
  const len = sql.length;
  const c2 = sql.charAt(startIdx + 2);
  let bangAfter = -1;
  if (c2 === "!") {
    bangAfter = startIdx + 3;
  } else if ((c2 === "M" || c2 === "m") && sql.charAt(startIdx + 3) === "!") {
    bangAfter = startIdx + 4;
  }
  if (bangAfter !== -1 && bangAfter <= len) {
    let i = bangAfter;
    while (i < len && sql.charAt(i) >= "0" && sql.charAt(i) <= "9") {
      i++;
    }
    return { nextIdx: i, conditionalDepthDelta: 1 };
  }
  const end = sql.indexOf("*/", startIdx + 2);
  return {
    nextIdx: end === -1 ? len : end + 2,
    conditionalDepthDelta: 0,
  };
}

function isLineBreakOrSpace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "\v" ||
    ch === "\f" ||
    ch === "\u2028" ||
    ch === "\u2029"
  );
}

function isDashCommentFollower(sql: string, idx: number): boolean {
  if (idx >= sql.length) return true;
  const ch = sql.charAt(idx);
  return isLineBreakOrSpace(ch) || sql.charCodeAt(idx) < 0x20;
}

/**
 * Database/table target extracted from tool args or SQL.
 */
export interface ResourceTarget {
  database?: string;
  table?: string;
}

function isSqlIdentCharCode(code: number, ch: string): boolean {
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 128 && IDENT_CHAR_RE.test(ch);
}

/**
 * Tokenize SQL string into structural tokens for target extraction.
 */
export function tokenizeSql(sql: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = sql.length;
  let i = 0;
  let conditionalDepth = 0;

  while (i < len) {
    const ch = sql.charAt(i);
    const next = i + 1 < len ? sql.charAt(i + 1) : "";

    if (isLineBreakOrSpace(ch)) {
      i++;
      continue;
    }
    if (ch === "-" && next === "-" && isDashCommentFollower(sql, i + 2)) {
      i = skipLineComment(sql, i + 2);
      continue;
    }
    if (ch === "#") {
      i = skipLineComment(sql, i + 1);
      continue;
    }
    if (ch === "/" && next === "*") {
      const res = skipBlockCommentOrVersioned(sql, i);
      conditionalDepth += res.conditionalDepthDelta;
      i = res.nextIdx;
      continue;
    }
    if (conditionalDepth > 0 && ch === "*" && next === "/") {
      conditionalDepth--;
      i += 2;
      continue;
    }
    if (ch === "`" || ch === "'" || ch === '"') {
      const res = readQuoted(sql, i, ch, ch === "'");
      const kind = ch === "`" ? "quotedId" : ch === "'" ? "string" : "dquote";
      tokens.push({ kind, value: res.value, upper: "" });
      i = res.nextIdx;
      continue;
    }
    const punctKind = SINGLE_CHAR_KINDS[ch];
    if (punctKind !== undefined) {
      tokens.push({ kind: punctKind, value: ch, upper: "" });
      i++;
      continue;
    }

    const code = sql.charCodeAt(i);
    if (isSqlIdentCharCode(code, ch)) {
      const start = i++;
      while (i < len && isSqlIdentCharCode(sql.charCodeAt(i), sql.charAt(i))) i++;
      const value = sql.slice(start, i);
      tokens.push({ kind: "word", value, upper: value.toUpperCase() });
      continue;
    }
    tokens.push({ kind: "other", value: ch, upper: "" });
    i++;
  }

  return tokens;
}

/** Remove wrapping backtick or double-quote delimiters from an identifier. */
export function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).replace(/``/g, "`");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

const SIMPLE_QUALIFIED_NAME_RE = /^[a-zA-Z0-9_$]+(?:\.[a-zA-Z0-9_$]+)?$/;

/** Parse an optionally schema-qualified identifier (`db.table` or `table`). */
export function parseQualifiedName(
  raw: string,
): { database?: string; table: string } | null {
  const trimmed = raw.trim();
  if (SIMPLE_QUALIFIED_NAME_RE.test(trimmed)) {
    const dotIdx = trimmed.indexOf(".");
    return dotIdx === -1
      ? { table: trimmed }
      : { database: trimmed.slice(0, dotIdx), table: trimmed.slice(dotIdx + 1) };
  }
  const tokens = tokenizeSql(raw);
  const isIdent = (tok: SqlToken | undefined): tok is SqlToken =>
    tok !== undefined &&
    (tok.kind === "word" || tok.kind === "quotedId" || tok.kind === "dquote");

  if (tokens.length === 3 && isIdent(tokens[0]) && tokens[1]?.kind === "dot" && isIdent(tokens[2])) {
    return { database: tokens[0].value, table: tokens[2].value };
  }
  if (tokens.length === 1 && isIdent(tokens[0])) {
    return { table: tokens[0].value };
  }
  const unquoted = unquoteIdent(raw);
  return unquoted !== "" ? { table: unquoted } : null;
}
