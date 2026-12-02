import { ValidationError } from "../../types/index.js";
import {
  DANGEROUS_QUERY_PATTERNS,
  READ_ONLY_KEYWORDS,
  WRITE_KEYWORDS,
} from "./constants.js";

const WRITE_KEYWORD_SET: ReadonlySet<string> = new Set(WRITE_KEYWORDS);

const TOP_LEVEL_WRITE_KEYWORDS: ReadonlySet<string> = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "DROP",
  "CREATE",
  "ALTER",
  "TRUNCATE",
  "REPLACE",
  "GRANT",
  "REVOKE",
  "RENAME",
  "LOAD",
  "CALL",
  "HANDLER",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "LOCK",
  "UNLOCK",
  "FLUSH",
  "RESET",
  "PURGE",
  "KILL",
  "SHUTDOWN",
  "INSTALL",
  "UNINSTALL",
]);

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

/**
 * Single-pass state-machine SQL lexer.
 * Unwraps valid MySQL/MariaDB executable comments (`/*!` / `/*M!`), strips
 * standard comments (`-- `, `#`, `/* ... *\/`), and preserves literals accurately.
 */
function lexSqlSinglePass(sql: string): LexedSqlResult {
  let sanitized = "";
  let unwrapped = "";
  let hasTrailingDashComment = false;
  let execDepth = 0;
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (ch === "'" || ch === '"') {
      const end = consumeQuotedString(sql, i, ch);
      sanitized += " '__STR__' ";
      unwrapped += sql.slice(i, end);
      i = end;
    } else if (ch === "`") {
      const end = consumeBacktickIdent(sql, i);
      sanitized += " `__ID__` ";
      unwrapped += sql.slice(i, end);
      i = end;
    } else if (isDashCommentStart(sql, i)) {
      const res = consumeLineToEnd(sql, i + 2);
      if (res.trailingEmpty) hasTrailingDashComment = true;
      sanitized += " ";
      unwrapped += " ";
      i = res.nextPos;
    } else if (ch === "#") {
      const res = consumeLineToEnd(sql, i + 1);
      if (res.trailingEmpty) hasTrailingDashComment = true;
      sanitized += " ";
      unwrapped += " ";
      i = res.nextPos;
    } else if (execDepth > 0 && ch === "*" && next === "/") {
      execDepth--;
      sanitized += " ";
      unwrapped += " ";
      i += 2;
    } else if (ch === "/" && next === "*") {
      const res = handleBlockOrExecComment(sql, i, execDepth);
      execDepth = res.nextExecDepth;
      sanitized += " ";
      unwrapped += " ";
      i = res.nextPos;
    } else {
      sanitized += ch;
      unwrapped += ch;
      i++;
    }
  }

  if (execDepth > 0) {
    throw new ValidationError("Query contains potentially dangerous patterns");
  }

  return {
    sanitized,
    strippedLeading: unwrapped.trimStart(),
    hasTrailingDashComment,
  };
}

/**
 * Strip all leading whitespace and SQL comments (`--`, `#`, `/* ... *\/`),
 * after single-pass unwrapping of MySQL/MariaDB executable comments.
 */
export function stripLeadingSqlComments(sql: string): string {
  return lexSqlSinglePass(sql).strippedLeading;
}

/**
 * Strip comments, quoted string literals, and backtick identifiers via single-pass
 * lexing so downstream keyword scanners (e.g., LIMIT/OFFSET checks) cannot misread literals.
 */
export function sanitizeSqlForKeywordScan(sql: string): string {
  return lexSqlSinglePass(sql).sanitized;
}

function extractTopLevelTokens(sanitizedSql: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  const tokenRegex = /\(|\)|;|[A-Za-z_][A-Za-z0-9_]*|=/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(sanitizedSql)) !== null) {
    const tok = match[0];
    if (tok === "(") {
      depth++;
    } else if (tok === ")") {
      if (depth > 0) depth--;
    } else if (depth === 0) {
      tokens.push(tok.toUpperCase());
    }
  }

  return tokens;
}

function enforceReadOnlyQuery(
  strippedLeading: string,
  sanitizedSql: string,
): void {
  const leadingStatement = strippedLeading.replace(/^[\s(]+/, "").toUpperCase();
  const firstWordMatch = /^([A-Z_]+)/.exec(leadingStatement);
  const firstKeyword = firstWordMatch?.[1] ?? "";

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

  const topLevelTokens = extractTopLevelTokens(sanitizedSql);

  const semiIdx = topLevelTokens.indexOf(";");
  if (semiIdx !== -1 && semiIdx < topLevelTokens.length - 1) {
    throw new ValidationError(
      "Query contains potentially dangerous patterns",
    );
  }

  if (firstKeyword === "WITH") {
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
    firstKeyword === "EXPLAIN" &&
    topLevelTokens.includes("ANALYZE")
  ) {
    for (const tok of topLevelTokens) {
      if (TOP_LEVEL_WRITE_KEYWORDS.has(tok)) {
        throw new ValidationError(
          `Read-only mode: ${tok} statements are not allowed`,
        );
      }
    }
  }

  if (
    /\bFOR\s+(?:UPDATE|SHARE)\b/i.test(sanitizedSql) ||
    /\bLOCK\s+IN\s+SHARE\s+MODE\b/i.test(sanitizedSql) ||
    /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i.test(sanitizedSql)
  ) {
    throw new ValidationError(
      "Read-only mode: locking or file export clauses are not allowed",
    );
  }
}

/**
 * Validate query for safety (SQL injection prevention & read-only enforcement).
 */
export function validateSqlSafety(sql: string, isReadOnly: boolean): void {
  if (!sql || typeof sql !== "string") {
    throw new ValidationError("Query must be a non-empty string");
  }

  const { sanitized, strippedLeading, hasTrailingDashComment } =
    lexSqlSinglePass(sql);

  if (strippedLeading.length === 0) {
    throw new ValidationError("Query must be a non-empty string");
  }

  if (hasTrailingDashComment) {
    throw new ValidationError("Query contains potentially dangerous patterns");
  }

  for (const pattern of DANGEROUS_QUERY_PATTERNS) {
    if (pattern.test(sanitized)) {
      throw new ValidationError(
        "Query contains potentially dangerous patterns",
      );
    }
  }

  if (isReadOnly) {
    enforceReadOnlyQuery(strippedLeading, sanitized);
  }
}
