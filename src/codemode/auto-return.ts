/**
 * mysql-mcp — Code Mode Auto-Return Transform
 *
 * Lexical scanner that locates the last top-level statement outside strings,
 * templates, and comments and prepends `return ` when it is an expression.
 */

import { copyRegexLiteral } from "./js-comment-stripper.js";
import {
  createJsRegexTracker,
  isBlockEndAtTracker,
  isRegexAtTracker,
  trackJsToken,
  type JsRegexTracker,
} from "./js-regex-tracker.js";

const NON_RETURNABLE =
  /^(?:return\b|throw\b|debugger\b|const\b|let\b|var\b|if\b|else\b|for\b|while\b|do\b|switch\b|try\b|catch\b|finally\b|class\b|function\b|async\s+function\b|[A-Za-z_$][A-Za-z0-9_$]*\s*:|\{|\})/;

const TRAILING_CONT_KEYWORDS = new Set([
  "await",
  "return",
  "throw",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "else",
  "do",
  "case",
  "of",
]);

const LEADING_CONT_RE =
  /^(?:\.(?!\.\.)|\?\.|\?\?|&&|\|\||=>|===?|!==?|<=|>=|[?:*%&|^<>)\]}]|(?:in|instanceof)\b)/;

const AMBIGUOUS_BINARY_LEADING_RE = /^(?:[+-](?![+-])|\/(?![/*]))/;

const HEADER_KEYWORD_RE = /^(?:if|for|while|with)$/;

const EXPR_CONTINUING_PREFIX_RE = /^[[(`]/;

function canContinueWithCallOrIndex(lastToken: string): boolean {
  if (!lastToken) return false;
  if (lastToken === ";" || lastToken === "}" || lastToken === "{") return false;
  return !TRAILING_CONT_KEYWORDS.has(lastToken);
}

function skipString(code: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < code.length) {
    const c = code.charAt(i);
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (c === quote) {
      return i + 1;
    }
    i += 1;
  }
  return code.length;
}

function findNextLineBreak(code: string, fromIdx: number): number {
  for (let i = fromIdx; i < code.length; i++) {
    const c = code.charAt(i);
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
      return i;
    }
  }
  return -1;
}

function skipTemplateLiteral(code: string, start: number): number {
  let i = start + 1;
  const braceDepth: number[] = [];
  let tplTracker = createJsRegexTracker();
  while (i < code.length) {
    const c = code.charAt(i);
    const next = code.charAt(i + 1);
    if (c === "\\") {
      i += 2;
      continue;
    }
    if (braceDepth.length > 0) {
      const top = braceDepth.length - 1;
      const cur = braceDepth[top] ?? 1;
      if (c === "{") {
        braceDepth[top] = cur + 1;
        trackJsToken(tplTracker, "{");
      } else if (c === "}") {
        if (cur <= 1) {
          braceDepth.pop();
          tplTracker = createJsRegexTracker();
        } else {
          braceDepth[top] = cur - 1;
          trackJsToken(tplTracker, "}");
        }
      } else if (c === "'" || c === '"') {
        i = skipString(code, i, c);
        trackJsToken(tplTracker, "_LIT_");
        continue;
      } else if (c === "`") {
        i = skipTemplateLiteral(code, i);
        trackJsToken(tplTracker, "_LIT_");
        continue;
      } else if (c === "/" && next === "/") {
        const nl = findNextLineBreak(code, i + 2);
        i = nl === -1 ? code.length : nl + 1;
        continue;
      } else if (c === "/" && next === "*") {
        const end = code.indexOf("*/", i + 2);
        i = end === -1 ? code.length : end + 2;
        continue;
      } else if (c === "/" && isRegexAtTracker(tplTracker)) {
        i = copyRegexLiteral(code, i).nextPos;
        trackJsToken(tplTracker, "_REGEX_");
        continue;
      } else if (/\s/.test(c)) {
        // whitespace ignored
      } else {
        const { token, step } = consumeIdentifierOrOp(code, i, c, next);
        trackJsToken(tplTracker, token);
        i += step;
        continue;
      }
      i += 1;
      continue;
    }
    if (c === "`") {
      return i + 1;
    }
    if (c === "$" && next === "{") {
      braceDepth.push(1);
      tplTracker = createJsRegexTracker();
      i += 2;
      continue;
    }
    i += 1;
  }
  return code.length;
}

interface NextCodeMemo {
  minStart: number;
  nextIdx: number;
  nextCode: string;
}

function peekNextCodeStart(
  code: string,
  start: number,
  maxLen?: number,
  memo?: NextCodeMemo,
): string {
  if (memo && start >= memo.minStart && start <= memo.nextIdx) {
    return memo.nextCode;
  }
  let i = start;
  while (i < code.length) {
    const ch = code.charAt(i);
    const next = code.charAt(i + 1);
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      const nl = findNextLineBreak(code, i + 2);
      if (nl === -1) {
        if (memo) {
          memo.minStart = start;
          memo.nextIdx = code.length;
          memo.nextCode = "";
        }
        return "";
      }
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) {
        if (memo) {
          memo.minStart = start;
          memo.nextIdx = code.length;
          memo.nextCode = "";
        }
        return "";
      }
      i = end + 2;
      continue;
    }
    const result = maxLen !== undefined ? code.slice(i, i + maxLen) : code.slice(i);
    if (memo) {
      memo.minStart = start;
      memo.nextIdx = i;
      memo.nextCode = result;
    }
    return result;
  }
  if (memo) {
    memo.minStart = start;
    memo.nextIdx = code.length;
    memo.nextCode = "";
  }
  return "";
}

function endsWithContinuationToken(lastToken: string): boolean {
  if (!lastToken) return false;
  if (lastToken === "++" || lastToken === "--") return false;
  if (TRAILING_CONT_KEYWORDS.has(lastToken)) return true;
  const last = lastToken.charAt(lastToken.length - 1);
  return "?:,=+-*/%&|^~!<>.".includes(last);
}

function isNewlineContinuation(
  code: string,
  nlPos: number,
  lastToken: string,
  tracker: JsRegexTracker,
  justEndedDoWhile = false,
  memo?: NextCodeMemo,
): boolean {
  if (justEndedDoWhile || lastToken === "") return false;
  if (endsWithContinuationToken(lastToken)) return true;
  const nextCode = peekNextCodeStart(code, nlPos + 1, 16, memo);
  if (nextCode === "") return false;
  if (LEADING_CONT_RE.test(nextCode)) return true;
  if (AMBIGUOUS_BINARY_LEADING_RE.test(nextCode)) {
    return (
      lastToken !== "" &&
      lastToken !== ";" &&
      !(lastToken === "}" && isBlockEndAtTracker(tracker))
    );
  }
  return EXPR_CONTINUING_PREFIX_RE.test(nextCode) && canContinueWithCallOrIndex(lastToken);
}

const IDENT_TOKEN_STICKY_RE = /[A-Za-z0-9_$]+/y;

function consumeIdentifierOrOp(
  code: string,
  i: number,
  ch: string,
  next: string,
): { token: string; step: number } {
  if (/[A-Za-z_$]/.test(ch)) {
    IDENT_TOKEN_STICKY_RE.lastIndex = i;
    const match = IDENT_TOKEN_STICKY_RE.exec(code);
    const token = match ? match[0] : ch;
    return { token, step: token.length };
  }
  if ((ch === "+" && next === "+") || (ch === "-" && next === "-") || (ch === "=" && next === ">")) {
    return { token: ch + next, step: 2 };
  }
  return { token: ch, step: 1 };
}

interface HeaderTrackState {
  awaitingParen: boolean;
  inHeaderParen: boolean;
  waitingBody: boolean;
  pendingDoWhile: boolean;
  awaitingDoWhileParen: boolean;
  inDoWhileParen: boolean;
  justEndedDoWhile: boolean;
}

function updateHeaderOnToken(
  st: HeaderTrackState,
  token: string,
  prevToken: string,
  depthAfter: number,
): void {
  st.justEndedDoWhile = false;
  if (depthAfter === 0) {
    if (st.inDoWhileParen && token === ")") {
      st.inDoWhileParen = false;
      st.justEndedDoWhile = true;
      return;
    }
    if (st.inHeaderParen && token === ")") {
      st.inHeaderParen = false;
      st.waitingBody = true;
      return;
    }
    const atStmtBoundary =
      st.waitingBody ||
      prevToken === "" ||
      prevToken === ";" ||
      prevToken === "}" ||
      prevToken === "{" ||
      prevToken === ")" ||
      prevToken === "else";
    if (prevToken !== "." && token === "while" && st.pendingDoWhile) {
      st.pendingDoWhile = false;
      st.awaitingDoWhileParen = true;
      st.waitingBody = false;
      return;
    }
    if (prevToken !== "." && token === "do" && atStmtBoundary) {
      st.pendingDoWhile = true;
      st.waitingBody = true;
      return;
    }
    if (prevToken !== "." && HEADER_KEYWORD_RE.test(token) && atStmtBoundary) {
      st.awaitingParen = true;
      st.waitingBody = false;
      return;
    }
    if (prevToken !== "." && token === "else") {
      st.waitingBody = true;
      return;
    }
    if (st.waitingBody && token !== "(") {
      st.waitingBody = false;
    }
    return;
  }
  if (depthAfter === 1 && token === "(") {
    if (st.awaitingDoWhileParen) {
      st.awaitingDoWhileParen = false;
      st.inDoWhileParen = true;
    } else if (st.awaitingParen) {
      st.awaitingParen = false;
      st.inHeaderParen = true;
    }
  } else if (depthAfter === 1 && token === "{" && st.waitingBody) {
    st.waitingBody = false;
  }
}

function hasLineBreakInRange(code: string, start: number, end: number): boolean {
  for (let idx = start; idx < end; idx++) {
    const ch = code.charCodeAt(idx);
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
      return true;
    }
  }
  return false;
}

function scanBlockComment(
  code: string,
  i: number,
  depth: number,
  waitingBody: boolean,
  justEndedDoWhile: boolean,
  lastToken: string,
  tracker: JsRegexTracker,
  memo?: NextCodeMemo,
): { commentEnd: number; boundary: number } {
  const end = code.indexOf("*/", i + 2);
  const bodyEnd = end === -1 ? code.length : end;
  const commentEnd = end === -1 ? code.length : end + 2;
  const isNewlineSep =
    depth === 0 &&
    !waitingBody &&
    hasLineBreakInRange(code, i + 2, bodyEnd) &&
    !isNewlineContinuation(code, commentEnd - 1, lastToken, tracker, justEndedDoWhile, memo);
  return { commentEnd, boundary: isNewlineSep ? commentEnd - 1 : -1 };
}

function findLastStatementStart(code: string): {
  splitIndex: number;
  hasTrailingSemicolon: boolean;
} {
  let depth = 0, splitIndex = -1, pendingBoundary = -1, hasTrailingSemicolon = false;
  let lastToken = "", i = 0;
  const tracker = createJsRegexTracker();
  const nextCodeMemo: NextCodeMemo = { minStart: -1, nextIdx: -1, nextCode: "" };
  const hdr: HeaderTrackState = {
    awaitingParen: false,
    inHeaderParen: false,
    waitingBody: false,
    pendingDoWhile: false,
    awaitingDoWhileParen: false,
    inDoWhileParen: false,
    justEndedDoWhile: false,
  };
  const commitBoundary = (): void => {
    if (pendingBoundary !== -1) { splitIndex = pendingBoundary; pendingBoundary = -1; }
    hasTrailingSemicolon = false;
  };
  while (i < code.length) {
    const ch = code.charAt(i), next = code.charAt(i + 1);
    if (ch === "'" || ch === '"' || ch === "`") {
      commitBoundary();
      i = ch === "`" ? skipTemplateLiteral(code, i) : skipString(code, i, ch);
      updateHeaderOnToken(hdr, ch, lastToken, depth);
      lastToken = ch;
      trackJsToken(tracker, "_LIT_");
    } else if (ch === "/" && next === "/") {
      const nl = findNextLineBreak(code, i + 2);
      if (nl === -1) break;
      i = nl;
    } else if (ch === "/" && next === "*") {
      const { commentEnd, boundary } = scanBlockComment(code, i, depth, hdr.waitingBody, hdr.justEndedDoWhile, lastToken, tracker, nextCodeMemo);
      if (boundary !== -1) pendingBoundary = boundary;
      i = commentEnd;
    } else if (ch === "/" && isRegexAtTracker(tracker)) {
      commitBoundary();
      i = copyRegexLiteral(code, i).nextPos;
      updateHeaderOnToken(hdr, "/", lastToken, depth);
      lastToken = "/";
      trackJsToken(tracker, "_REGEX_");
    } else if (ch === ";" || ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      if (depth === 0 && (ch === ";" || (!hdr.waitingBody && !isNewlineContinuation(code, i, lastToken, tracker, hdr.justEndedDoWhile, nextCodeMemo)))) {
        if (ch === ";") {
          hdr.waitingBody = false;
          hdr.justEndedDoWhile = false;
          hasTrailingSemicolon = true;
        }
        pendingBoundary = i;
      }
      if (ch === ";") {
        lastToken = ";";
        trackJsToken(tracker, ";");
      }
      i += 1;
    } else if (/\s/.test(ch)) {
      i += 1;
    } else {
      commitBoundary();
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if ((ch === "}" || ch === "]" || ch === ")") && depth > 0) depth -= 1;
      const { token, step } = consumeIdentifierOrOp(code, i, ch, next);
      updateHeaderOnToken(hdr, token, lastToken, depth);
      lastToken = token;
      trackJsToken(tracker, token);
      i += step;
    }
  }
  return { splitIndex, hasTrailingSemicolon };
}

/**
 * Transform user code so the last expression statement gets an
 * implicit `return`, enabling the IIFE wrapper to propagate the value.
 */
export function transformAutoReturn(code: string): string {
  const trimmed = code.trimEnd();
  if (!trimmed) return code;

  const { splitIndex, hasTrailingSemicolon } = findLastStatementStart(trimmed);
  if (hasTrailingSemicolon) {
    return code;
  }

  const lastStmt = (
    splitIndex >= 0 ? trimmed.slice(splitIndex + 1) : trimmed
  ).trim();

  const lastStmtCode = peekNextCodeStart(lastStmt, 0, 32);
  if (!lastStmt || !lastStmtCode || NON_RETURNABLE.test(lastStmtCode)) {
    return code;
  }

  if (splitIndex >= 0) {
    const before = trimmed.slice(0, splitIndex + 1);
    return `${before}\nreturn ${lastStmt}`;
  }

  return `return ${trimmed}`;
}
