/**
 * mysql-mcp - Linear O(N) SQL Credential Redactor
 *
 * Redacts SQL authentication secrets (`IDENTIFIED [WITH plugin] BY|AS ...`,
 * `RANDOM PASSWORD ... REPLACE ...`, `SET PASSWORD [FOR ...] = ...`,
 * `SOURCE_PASSWORD = ...`, `MASTER_PASSWORD = ...`) including inline block
 * and line comments and multiline literals without regex backtracking.
 */

const QUOTE_CHAR_SINGLE = "'";
const QUOTE_CHAR_DOUBLE = '"';
const QUOTE_CHAR_BACKTICK = "`";

function isWordChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function isIdentBoundChar(ch: string): boolean {
  return ch !== "" && (isWordChar(ch) || ch === "$");
}

function isWhitespace(ch: string): boolean {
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

function readWord(str: string, start: number): { word: string; upper: string; end: number } | null {
  if (start >= str.length || !isWordChar(str.charAt(start))) return null;
  let end = start + 1;
  while (end < str.length && isWordChar(str.charAt(end))) end++;
  const word = str.slice(start, end);
  return { word, upper: word.toUpperCase(), end };
}

function skipSqlGap(str: string, start: number): number {
  let i = start;
  const len = str.length;
  while (i < len) {
    const ch = str.charAt(i);
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && i + 1 < len && str.charAt(i + 1) === "*") {
      const closeIdx = str.indexOf("*/", i + 2);
      i = closeIdx === -1 ? len : closeIdx + 2;
      continue;
    }
    if ((ch === "-" && i + 1 < len && str.charAt(i + 1) === "-") || ch === "#") {
      i += ch === "#" ? 1 : 2;
      while (i < len) {
        const c = str.charAt(i);
        if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    break;
  }
  return i;
}

function readQuotedLit(str: string, start: number, allowUnclosedAtEof = false): { end: number } | null {
  const quote = str.charAt(start);
  if (quote !== QUOTE_CHAR_SINGLE && quote !== QUOTE_CHAR_DOUBLE) return null;
  let i = start + 1;
  const len = str.length;
  while (i < len) {
    const ch = str.charAt(i);
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (i + 1 < len && str.charAt(i + 1) === quote) {
        i += 2;
        continue;
      }
      return { end: i + 1 };
    }
    i++;
  }
  return allowUnclosedAtEof ? { end: len } : null;
}

function skipPluginIdentifier(
  str: string,
  start: number,
  maxLen = str.length,
  stopAtSemi = false,
): number | null {
  const ch = str.charAt(start);
  const stopAt = Math.min(str.length, start + maxLen);
  if (ch === QUOTE_CHAR_BACKTICK || ch === QUOTE_CHAR_SINGLE || ch === QUOTE_CHAR_DOUBLE) {
    let i = start + 1;
    while (i < stopAt) {
      const cur = str.charAt(i);
      if (cur === "\\" && ch !== QUOTE_CHAR_BACKTICK) {
        i += 2;
        continue;
      }
      if (cur === ch) {
        if (i + 1 < stopAt && str.charAt(i + 1) === ch) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      if (cur === "\r" || cur === "\n" || (stopAtSemi && cur === ";")) return null;
      i++;
    }
    return null;
  }
  let end = start;
  while (end < stopAt) {
    const cur = str.charAt(end);
    if (isWordChar(cur) || cur === "-" || cur === ".") {
      end++;
    } else {
      break;
    }
  }
  return end > start ? end : null;
}

const PASSWORD_HASH_FUNCTIONS = new Set([
  "PASSWORD",
  "OLD_PASSWORD",
  "SHA2",
  "MD5",
  "SHA1",
  "SHA",
  "AES_ENCRYPT",
]);

function skipToClosingParenOrEnd(str: string, fromPos: number): number {
  let pos = fromPos;
  let depth = 1;
  while (pos < str.length && depth > 0) {
    const ch = str.charAt(pos);
    if (ch === QUOTE_CHAR_SINGLE || ch === QUOTE_CHAR_DOUBLE) {
      const lit = readQuotedLit(str, pos, true);
      pos = lit !== null ? lit.end : str.length;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    pos++;
  }
  return pos;
}

function readQuotedOrIntroducerLit(
  str: string,
  pos: number,
  allowUnclosedAtEof = false,
): { redactStart: number; end: number } | null {
  const direct = readQuotedLit(str, pos, allowUnclosedAtEof);
  if (direct !== null) {
    return { redactStart: pos, end: direct.end };
  }
  const introTok = readWord(str, pos);
  if (introTok !== null && (introTok.word.startsWith("_") || introTok.upper === "N")) {
    const litPos = skipSqlGap(str, introTok.end);
    const introLit = readQuotedLit(str, litPos, allowUnclosedAtEof);
    if (introLit !== null) {
      return { redactStart: litPos, end: introLit.end };
    }
  }
  return null;
}

function findPasswordClauseLiteral(
  str: string,
  pos: number,
  allowRandomPassword: boolean,
): { redactStart: number; redactEnd: number; resumePos: number } | null {
  const tok = readWord(str, pos);
  if (allowRandomPassword && tok?.upper === "RANDOM") {
    const p2 = skipSqlGap(str, tok.end);
    if (p2 > tok.end) {
      const pwTok = readWord(str, p2);
      if (pwTok?.upper === "PASSWORD") {
        return { redactStart: -1, redactEnd: -1, resumePos: pwTok.end };
      }
    }
  }
  if (tok !== null && PASSWORD_HASH_FUNCTIONS.has(tok.upper)) {
    const afterFn = skipSqlGap(str, tok.end);
    if (str.charAt(afterFn) === "(") {
      const innerPos = skipSqlGap(str, afterFn + 1);
      const lit = readQuotedOrIntroducerLit(str, innerPos, true);
      if (lit !== null) {
        const resumePos = skipToClosingParenOrEnd(str, lit.end);
        return { redactStart: lit.redactStart, redactEnd: lit.end, resumePos };
      }
    } else if (tok.upper === "PASSWORD" && afterFn > tok.end) {
      const lit = readQuotedOrIntroducerLit(str, afterFn, true);
      if (lit !== null) {
        return { redactStart: lit.redactStart, redactEnd: lit.end, resumePos: lit.end };
      }
    }
  }
  const directLit = readQuotedOrIntroducerLit(str, pos, true);
  if (directLit !== null) {
    return {
      redactStart: directLit.redactStart,
      redactEnd: directLit.end,
      resumePos: directLit.end,
    };
  }
  return null;
}

function redactOptionalReplace(str: string, resume: number, spans: [number, number][]): number {
  const repGap = skipSqlGap(str, resume);
  if (repGap > resume) {
    const repKw = readWord(str, repGap);
    if (repKw?.upper === "REPLACE") {
      const oldPos = skipSqlGap(str, repKw.end);
      if (oldPos > repKw.end) {
        const oldLit = readQuotedOrIntroducerLit(str, oldPos, true);
        if (oldLit !== null) {
          spans.push([oldLit.redactStart, oldLit.end]);
          return oldLit.end;
        }
      }
    }
  }
  return resume;
}

function tryRedactIdentified(str: string, wordEnd: number, spans: [number, number][]): number | null {
  const g1 = skipSqlGap(str, wordEnd);
  if (g1 === wordEnd) return null;
  let pos = g1;
  const kw1 = readWord(str, pos);
  if (kw1 === null) return null;

  if (kw1.upper === "WITH") {
    const afterWith = skipSqlGap(str, kw1.end);
    if (afterWith === kw1.end) return null;
    const pluginEnd = skipPluginIdentifier(str, afterWith);
    if (pluginEnd === null) return null;
    const afterPlugin = skipSqlGap(str, pluginEnd);
    if (afterPlugin === pluginEnd) return null;
    pos = afterPlugin;
  }

  const byOrAs = readWord(str, pos);
  if (byOrAs === null || (byOrAs.upper !== "BY" && byOrAs.upper !== "AS")) {
    return null;
  }
  const valPos = skipSqlGap(str, byOrAs.end);
  if (valPos === byOrAs.end) return null;

  const first = findPasswordClauseLiteral(str, valPos, byOrAs.upper === "BY");
  if (first === null) return null;
  if (first.redactStart >= 0) {
    spans.push([first.redactStart, first.redactEnd]);
  }
  return redactOptionalReplace(str, first.resumePos, spans);
}

function scanSetPasswordForTarget(
  str: string,
  startCur: number,
  limit: number,
): { ok: true; pos: number } | { ok: false; scannedTo: number } {
  let cur = startCur;
  while (cur < limit) {
    const ch = str.charAt(cur);
    if (ch === "=" || ch === ";") break;
    if (ch !== QUOTE_CHAR_SINGLE && ch !== QUOTE_CHAR_DOUBLE && ch !== QUOTE_CHAR_BACKTICK) {
      cur++;
      continue;
    }
    const end = skipPluginIdentifier(str, cur, limit - cur, true);
    if (end === null) {
      let failEnd = cur + 1;
      while (
        failEnd < limit &&
        str.charAt(failEnd) !== ";" &&
        str.charAt(failEnd) !== "\r" &&
        str.charAt(failEnd) !== "\n"
      ) {
        failEnd++;
      }
      return { ok: false, scannedTo: failEnd };
    }
    cur = end;
  }
  return { ok: true, pos: cur };
}

function tryRedactSetPassword(
  str: string,
  wordEnd: number,
  spans: [number, number][],
): { nextPos: number | null; scannedTo: number } {
  const g1 = skipSqlGap(str, wordEnd);
  if (g1 === wordEnd) return { nextPos: null, scannedTo: wordEnd };
  const pwKw = readWord(str, g1);
  if (pwKw?.upper !== "PASSWORD") return { nextPos: null, scannedTo: wordEnd };

  let pos = skipSqlGap(str, pwKw.end);
  const forKw = readWord(str, pos);
  if (forKw?.upper === "FOR" && pos > pwKw.end) {
    const cur = skipSqlGap(str, forKw.end);
    const scanned = scanSetPasswordForTarget(str, cur, Math.min(str.length, cur + 2048));
    if (!scanned.ok) return { nextPos: null, scannedTo: scanned.scannedTo };
    pos = scanned.pos;
  }

  pos = skipSqlGap(str, pos);
  if (str.charAt(pos) !== "=") return { nextPos: null, scannedTo: pos };
  const valPos = skipSqlGap(str, pos + 1);
  const target = findPasswordClauseLiteral(str, valPos, false);
  if (target === null || target.redactStart < 0) return { nextPos: null, scannedTo: valPos };
  spans.push([target.redactStart, target.redactEnd]);
  const finalPos = redactOptionalReplace(str, target.resumePos, spans);
  return { nextPos: finalPos, scannedTo: finalPos };
}

function tryRedactAssignPassword(str: string, wordEnd: number, spans: [number, number][]): number | null {
  let afterKey = wordEnd;
  if (str.charAt(afterKey) === QUOTE_CHAR_BACKTICK) {
    afterKey++;
  }
  const eqPos = skipSqlGap(str, afterKey);
  let valStart: number;
  if (str.charAt(eqPos) === ":" && str.charAt(eqPos + 1) === "=") {
    valStart = eqPos + 2;
  } else if (str.charAt(eqPos) === "=") {
    valStart = eqPos + 1;
  } else {
    return null;
  }
  const valPos = skipSqlGap(str, valStart);
  const target = findPasswordClauseLiteral(str, valPos, false);
  if (target === null || target.redactStart < 0) return null;
  spans.push([target.redactStart, target.redactEnd]);
  return target.resumePos;
}

function isPasswordAssignKeyword(upper: string): boolean {
  return (
    upper === "PASSWORD" ||
    upper === "PASSWD" ||
    upper === "AUTHENTICATION_STRING" ||
    upper.endsWith("_PASSWORD")
  );
}

/**
 * Redact SQL password literals in linear O(N) time without regex backtracking.
 */
export function redactSqlCredentials(input: string): string {
  const spans: [number, number][] = [];
  const len = input.length;
  let i = 0;
  let setForHorizon = 0;

  while (i < len) {
    if (!isWordChar(input.charAt(i)) || (i > 0 && isIdentBoundChar(input.charAt(i - 1)))) {
      i++;
      continue;
    }
    const tok = readWord(input, i);
    if (tok === null) {
      i++;
      continue;
    }
    let nextPos: number | null = null;
    if (tok.upper === "IDENTIFIED") {
      nextPos = tryRedactIdentified(input, tok.end, spans);
    } else if (tok.upper === "SET" && i >= setForHorizon) {
      const setRes = tryRedactSetPassword(input, tok.end, spans);
      nextPos = setRes.nextPos;
      if (setRes.scannedTo > setForHorizon) {
        setForHorizon = setRes.scannedTo;
      }
    } else if (isPasswordAssignKeyword(tok.upper)) {
      nextPos = tryRedactAssignPassword(input, tok.end, spans);
    }
    i = nextPos !== null && nextPos > tok.end ? nextPos : tok.end;
  }

  if (spans.length === 0) return input;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start > cursor) parts.push(input.slice(cursor, start));
    parts.push("'[REDACTED]'");
    cursor = end;
  }
  if (cursor < len) parts.push(input.slice(cursor));
  return parts.join("");
}
