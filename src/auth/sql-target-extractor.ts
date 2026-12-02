/**
 * mysql-mcp - SQL Target Extraction for OAuth Resource Scopes
 *
 * Single-pass SQL lexer and table/database target extraction helpers used by
 * scope-enforcement.ts to keep modules modular and under 450 lines.
 */

export interface ResourceTarget {
  database?: string;
  table?: string;
}

const QUALIFIED_IDENT =
  "(?:`(?:[^`]|``)+`|[a-zA-Z0-9_$]+)(?:\\s*\\.\\s*(?:`(?:[^`]|``)+`|[a-zA-Z0-9_$]+))?";

const SQL_CLAUSE_TARGET_RE = new RegExp(
  `\\b(?:(?:FROM|JOIN)(?:\\s+LATERAL)?|INTO|(?:BEFORE|AFTER)\\s+(?:INSERT|UPDATE|DELETE)\\s+ON|(?<!\\b(?:BEFORE|AFTER)\\s+)(?:INSERT|REPLACE)(?:\\s+(?:LOW_PRIORITY|DELAYED|HIGH_PRIORITY|IGNORE))*(?:\\s+INTO)?|(?<!\\bON\\s+DUPLICATE\\s+KEY\\s+)(?<!\\b(?:ON|BEFORE|AFTER|FOR)\\s+)UPDATE(?:\\s+(?:LOW_PRIORITY|IGNORE))*|TABLE|TABLES|HANDLER|DESCRIBE|DESC|TRUNCATE(?:\\s+TABLE)?|DROP\\s+(?:TABLE|VIEW|TRIGGER|EVENT|INDEX)|ALTER\\s+(?:TABLE|VIEW|EVENT)|CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:TEMPORARY\\s+)?(?:TABLE|VIEW|TRIGGER|EVENT|INDEX))\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(?!LATERAL\\b)(${QUALIFIED_IDENT})`,
  "gi",
);

const SINGLE_IDENT = "(?:`(?:[^`]|``)+`|[a-zA-Z0-9_$]+)";

const SQL_DB_ONLY_RE = new RegExp(
  `\\b(?:USE(?!(?:\\s+(?:INDEX|KEY)\\b))|CREATE\\s+DATABASE|CREATE\\s+SCHEMA|DROP\\s+DATABASE|DROP\\s+SCHEMA|ALTER\\s+DATABASE|ALTER\\s+SCHEMA|SHOW\\s+(?:FULL\\s+)?TABLES\\s+(?:FROM|IN))\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(${SINGLE_IDENT})`,
  "gi",
);

const SQL_DYNAMIC_OR_GLOBAL_RE =
  /\b(CALL|PREPARE|EXECUTE|DEALLOCATE|LOAD\s+DATA|INTO\s+OUTFILE|INTO\s+DUMPFILE|RENAME\s+TABLE|SHOW\s+(?:DATABASES|SCHEMAS|PROCESSLIST|GRANTS|VARIABLES|GLOBAL\s+STATUS|ENGINE))\b/i;

const COMMA_JOIN_STOP_RE =
  /^(?:WHERE|GROUP|HAVING|ORDER|LIMIT|OFFSET|UNION|EXCEPT|INTERSECT|WINDOW|INNER|LEFT|RIGHT|CROSS|NATURAL|STRAIGHT_JOIN|JOIN|ON|USING|SET|INTO|FOR|LOCK|AS|RETURNING)$/i;

const TABLE_MODIFIER_RE =
  /^(?:PARTITION\s*\(|(?:USE|IGNORE|FORCE)\s+(?:INDEX|KEY)(?:\s+FOR\s+(?:JOIN|ORDER\s+BY|GROUP\s+BY))?\s*\()/i;

const COMMA_JOIN_CLAUSE_RE =
  /\b(?:FROM|(?<!\bON\s+DUPLICATE\s+KEY\s+)(?<!\b(?:ON|BEFORE|AFTER|FOR)\s+)UPDATE(?:\s+(?:LOW_PRIORITY|IGNORE))*)\s+/gi;

const IDENT_AT_RE = new RegExp(`^\\s*(?:AS\\s+)?(${QUALIFIED_IDENT})`, "i");

/** Remove surrounding backticks and unescape doubled backticks. */
export function unquoteIdent(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/``/g, "`");
  }
  return trimmed;
}

function findUnquotedDot(raw: string): number {
  let inBacktick = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charAt(i);
    if (ch === "`") {
      if (inBacktick && raw.charAt(i + 1) === "`") {
        i += 1;
      } else {
        inBacktick = !inBacktick;
      }
    } else if (ch === "." && !inBacktick) {
      return i;
    }
  }
  return -1;
}

/** Split an optional `db.table` qualified identifier into parts. */
export function parseQualifiedName(
  raw: string,
): { database?: string; table: string } | null {
  const cleaned = raw.trim();
  if (cleaned === "") {
    return null;
  }
  const dotIdx = findUnquotedDot(cleaned);
  if (dotIdx !== -1) {
    const db = unquoteIdent(cleaned.slice(0, dotIdx));
    const tbl = unquoteIdent(cleaned.slice(dotIdx + 1));
    if (db !== "" && tbl !== "") {
      return { database: db, table: tbl };
    }
  }
  const tbl = unquoteIdent(cleaned);
  return tbl !== "" ? { table: tbl } : null;
}

function skipBacktickIdent(sql: string, start: number): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql.charAt(i) === "`") {
      if (sql.charAt(i + 1) === "`") {
        i += 2;
      } else {
        return i + 1;
      }
    } else {
      i += 1;
    }
  }
  return sql.length;
}

function skipQuotedLiteral(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    if (ch === "\\") {
      i += 2;
    } else if (ch === quote) {
      if (sql.charAt(i + 1) === quote) {
        i += 2;
      } else {
        return i + 1;
      }
    } else {
      i += 1;
    }
  }
  return sql.length;
}

function isDashCommentStart(sql: string, index: number): boolean {
  if (sql.charAt(index) !== "-" || sql.charAt(index + 1) !== "-") {
    return false;
  }
  if (index + 2 >= sql.length) {
    return true;
  }
  const nextCode = sql.charCodeAt(index + 2);
  return /\s/.test(sql.charAt(index + 2)) || nextCode < 32;
}

function skipBlockCommentOrEnterExec(sql: string, i: number): { nextPos: number; enteredExec: boolean } {
  const isMysqlExec = sql.charAt(i + 2) === "!";
  const isMariaExec = sql.charAt(i + 2).toUpperCase() === "M" && sql.charAt(i + 3) === "!";
  if (isMysqlExec || isMariaExec) {
    let pos = i + (isMariaExec ? 4 : 3);
    while (pos < sql.length && /\d/.test(sql.charAt(pos))) {
      pos += 1;
    }
    return { nextPos: pos, enteredExec: true };
  }
  const end = sql.indexOf("*/", i + 2);
  return { nextPos: end === -1 ? sql.length : end + 2, enteredExec: false };
}

function stripCommentsAndStrings(sql: string): string {
  let out = "";
  let i = 0;
  let execDepth = 0;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    const next = sql.charAt(i + 1);
    if (ch === "'" || ch === '"') {
      i = skipQuotedLiteral(sql, i, ch);
      out += " '' ";
      continue;
    }
    if (ch === "`") {
      const end = skipBacktickIdent(sql, i);
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (isDashCommentStart(sql, i) || ch === "#") {
      const nl = sql.indexOf("\n", i + 1);
      i = nl === -1 ? sql.length : nl + 1;
      out += " ";
      continue;
    }
    if (execDepth > 0 && ch === "*" && next === "/") {
      execDepth -= 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      const res = skipBlockCommentOrEnterExec(sql, i);
      if (res.enteredExec) execDepth += 1;
      i = res.nextPos;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function readIdentAt(
  sql: string,
  pos: number,
): { raw: string; nextPos: number } | null {
  const rest = sql.slice(pos);
  const match = IDENT_AT_RE.exec(rest);
  if (match?.[1] === undefined) {
    return null;
  }
  return { raw: match[1], nextPos: pos + match[0].length };
}

function skipBalancedParens(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    const ch = sql.charAt(i);
    if (ch === "`") {
      i = skipBacktickIdent(sql, i);
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
    i += 1;
  }
  return sql.length;
}

function skipWhitespace(sql: string, start: number): number {
  let cursor = start;
  while (cursor < sql.length && /\s/.test(sql.charAt(cursor))) {
    cursor += 1;
  }
  return cursor;
}

function skipTableModifiers(sql: string, start: number): number {
  let cursor = skipWhitespace(sql, start);
  while (cursor < sql.length) {
    const match = TABLE_MODIFIER_RE.exec(sql.slice(cursor));
    if (match === null) {
      break;
    }
    const parenIdx = cursor + match[0].length - 1;
    cursor = skipWhitespace(sql, skipBalancedParens(sql, parenIdx));
  }
  return cursor;
}

function scanCommaListAt(
  sql: string,
  startCursor: number,
  targets: ResourceTarget[],
  depth = 0,
): void {
  if (depth > 16) return;
  let cursor = startCursor;
  while (cursor < sql.length) {
    cursor = skipWhitespace(sql, cursor);
    if (/^LATERAL\s*\(/i.test(sql.slice(cursor))) {
      cursor = sql.indexOf("(", cursor);
    }
    if (sql.charAt(cursor) === "(") {
      const afterParens = skipBalancedParens(sql, cursor);
      const inner = sql.slice(cursor + 1, afterParens - 1);
      if (!/^\s*(?:\(\s*)*(?:SELECT|WITH|VALUES|TABLE)\b/i.test(inner)) {
        scanCommaListAt(inner, 0, targets, depth + 1);
      }
      cursor = afterParens;
    } else {
      const first = readIdentAt(sql, cursor);
      if (first === null || COMMA_JOIN_STOP_RE.test(first.raw)) {
        break;
      }
      const parsed = parseQualifiedName(first.raw);
      if (parsed !== null) {
        targets.push(
          parsed.database !== undefined
            ? { database: parsed.database, table: parsed.table }
            : { table: parsed.table },
        );
      }
      cursor = first.nextPos;
    }
    cursor = skipTableModifiers(sql, cursor);
    const alias = readIdentAt(sql, cursor);
    if (alias !== null && !COMMA_JOIN_STOP_RE.test(alias.raw)) {
      cursor = skipWhitespace(sql, alias.nextPos);
      if (sql.charAt(cursor) === "(") {
        cursor = skipBalancedParens(sql, cursor);
      }
      cursor = skipTableModifiers(sql, cursor);
    }
    cursor = skipWhitespace(sql, cursor);
    if (sql.charAt(cursor) !== ",") {
      break;
    }
    cursor += 1;
  }
}

function extractCommaJoinTargets(sanitized: string): ResourceTarget[] {
  const targets: ResourceTarget[] = [];
  COMMA_JOIN_CLAUSE_RE.lastIndex = 0;
  let clauseMatch = COMMA_JOIN_CLAUSE_RE.exec(sanitized);
  while (clauseMatch !== null) {
    scanCommaListAt(sanitized, clauseMatch.index + clauseMatch[0].length, targets);
    clauseMatch = COMMA_JOIN_CLAUSE_RE.exec(sanitized);
  }
  return targets;
}

/** Extract table and database targets referenced in an arbitrary SQL statement. */
export function extractSqlTargets(
  sql: string,
): { targets: ResourceTarget[]; hasDynamicOrGlobal: boolean } {
  const sanitized = stripCommentsAndStrings(sql);
  if (SQL_DYNAMIC_OR_GLOBAL_RE.test(sanitized)) {
    return { targets: [], hasDynamicOrGlobal: true };
  }
  const targets: ResourceTarget[] = extractCommaJoinTargets(sanitized);
  SQL_CLAUSE_TARGET_RE.lastIndex = 0;
  let match: RegExpExecArray | null = SQL_CLAUSE_TARGET_RE.exec(sanitized);
  while (match !== null) {
    const token = match[1];
    if (token !== undefined) {
      const parsed = parseQualifiedName(token);
      if (parsed !== null && parsed.table !== "(") {
        targets.push(
          parsed.database !== undefined
            ? { database: parsed.database, table: parsed.table }
            : { table: parsed.table },
        );
      }
    }
    match = SQL_CLAUSE_TARGET_RE.exec(sanitized);
  }
  SQL_DB_ONLY_RE.lastIndex = 0;
  let dbMatch: RegExpExecArray | null = SQL_DB_ONLY_RE.exec(sanitized);
  while (dbMatch !== null) {
    const dbToken = dbMatch[1];
    if (dbToken !== undefined) {
      const database = unquoteIdent(dbToken);
      if (database !== "") {
        targets.push({ database });
      }
    }
    dbMatch = SQL_DB_ONLY_RE.exec(sanitized);
  }
  const deduped: ResourceTarget[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = `${target.database ?? ""}\0${target.table ?? ""}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(target);
    }
  }
  return { targets: deduped, hasDynamicOrGlobal: false };
}
