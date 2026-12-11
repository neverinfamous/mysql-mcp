/**
 * mysql-mcp — Code Mode Auto-Return Transform
 *
 * Lexical scanner that locates the last top-level statement outside strings,
 * templates, and comments and prepends `return ` when it is an expression.
 */

import { copyRegexLiteral as copyRegexLiteralImported } from "./js-comment-stripper.js";
import {
  isHtmlCloseCommentAt as isHtmlCloseCommentAtImported,
  isHtmlOpenCommentAt as isHtmlOpenCommentAtImported,
  isJsSpaceCode as isJsSpaceCodeImported,
  scanQuotedStringEnd as scanQuotedStringEndImported,
} from "./js-lexer-helpers.js";
import {
  createJsRegexTracker as createJsRegexTrackerImported,
  isBlockEndAtTracker as isBlockEndAtTrackerImported,
  isRegexAtTracker as isRegexAtTrackerImported,
  trackJsToken as trackJsTokenImported,
  type JsRegexTracker,
} from "./js-regex-tracker.js";

const copyRegexLiteral = copyRegexLiteralImported;
const isHtmlCloseCommentAt = isHtmlCloseCommentAtImported;
const isHtmlOpenCommentAt = isHtmlOpenCommentAtImported;
const isSpaceCode = isJsSpaceCodeImported;
const scanQuotedStringEnd = scanQuotedStringEndImported;
const createJsRegexTracker = createJsRegexTrackerImported;
const isBlockEndAtTracker = isBlockEndAtTrackerImported;
const isRegexAtTracker = isRegexAtTrackerImported;
const trackJsToken = trackJsTokenImported;

const NON_RETURNABLE =
  /^(?:return\b|throw\b|debugger\b|const\b|let\b|var\b|if\b|else\b|for\b|while\b|do\b|switch\b|try\b|catch\b|finally\b|class\b|function\b|async\s+function\b|[A-Za-z_$][A-Za-z0-9_$]*\s*:|\{|\})/;

const TRAILING_CONT_KEYWORDS = new Set([
  "await", "return", "throw", "in", "instanceof", "typeof", "void",
  "delete", "new", "else", "do", "case", "of",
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

const MAX_AUTO_RETURN_CACHE = 500;
const autoReturnCache = new Map<string, string>();

function isIdentStartCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function skipString(code: string, start: number, quoteCode: number): number {
  return scanQuotedStringEnd(code, start, quoteCode);
}

function findNextLineBreak(code: string, fromIdx: number): number {
  for (let i = fromIdx; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if (c === 10 || c === 13 || c === 8232 || c === 8233) {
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
    const codeUnit = code.charCodeAt(i);
    const nextUnit = code.charCodeAt(i + 1);
    if (codeUnit === 92) {
      i += 2;
      continue;
    }
    if (braceDepth.length > 0) {
      const top = braceDepth.length - 1;
      const cur = braceDepth[top] ?? 1;
      if (codeUnit === 123) {
        braceDepth[top] = cur + 1;
        trackJsToken(tplTracker, "{");
      } else if (codeUnit === 125) {
        if (cur <= 1) {
          braceDepth.pop();
          tplTracker = createJsRegexTracker();
        } else {
          braceDepth[top] = cur - 1;
          trackJsToken(tplTracker, "}");
        }
      } else if (codeUnit === 39 || codeUnit === 34) {
        i = skipString(code, i, codeUnit);
        trackJsToken(tplTracker, "_LIT_");
        continue;
      } else if (codeUnit === 96) {
        i = skipTemplateLiteral(code, i);
        trackJsToken(tplTracker, "_LIT_");
        continue;
      } else if (
        (codeUnit === 47 && nextUnit === 47) ||
        (codeUnit === 60 && isHtmlOpenCommentAt(code, i)) ||
        (codeUnit === 45 && isHtmlCloseCommentAt(code, i))
      ) {
        const nl = findNextLineBreak(code, i + (codeUnit === 60 ? 4 : codeUnit === 45 ? 3 : 2));
        i = nl === -1 ? code.length : nl + 1;
        continue;
      } else if (codeUnit === 47 && nextUnit === 42) {
        const end = code.indexOf("*/", i + 2);
        i = end === -1 ? code.length : end + 2;
        continue;
      } else if (codeUnit === 47 && isRegexAtTracker(tplTracker)) {
        i = copyRegexLiteral(code, i, false).nextPos;
        trackJsToken(tplTracker, "_REGEX_");
        continue;
      } else if (isSpaceCode(codeUnit)) {
        // whitespace ignored
      } else {
        const consumed = consumeIdentifierOrOp(code, i, codeUnit, nextUnit);
        trackJsToken(tplTracker, consumed.token);
        i += consumed.step;
        continue;
      }
      i += 1;
      continue;
    }
    if (codeUnit === 96) {
      return i + 1;
    }
    if (codeUnit === 36 && nextUnit === 123) {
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
    const codeUnit = code.charCodeAt(i);
    const nextUnit = code.charCodeAt(i + 1);
    if (isSpaceCode(codeUnit)) {
      i += 1;
      continue;
    }
    if (codeUnit === 47 && nextUnit === 47) {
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
    if (codeUnit === 47 && nextUnit === 42) {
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

// [INVARIANT]: Shared scratch token; callers must destructure .token/.step before the next consumeIdentifierOrOp() call.
const reusableIdentToken = { token: "", step: 1 };

function isIdentContCode(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 36;
}

function consumeIdentifierOrOp(
  code: string,
  i: number,
  codeUnit: number,
  nextUnit: number,
): { token: string; step: number } {
  if (isIdentStartCode(codeUnit)) {
    let j = i + 1;
    while (j < code.length && isIdentContCode(code.charCodeAt(j))) {
      j++;
    }
    const token = code.slice(i, j);
    reusableIdentToken.token = token;
    reusableIdentToken.step = token.length;
    return reusableIdentToken;
  }
  if ((codeUnit === 43 && nextUnit === 43) || (codeUnit === 45 && nextUnit === 45) || (codeUnit === 61 && nextUnit === 62)) {
    reusableIdentToken.token = codeUnit === 43 ? "++" : codeUnit === 45 ? "--" : "=>";
    reusableIdentToken.step = 2;
    return reusableIdentToken;
  }
  reusableIdentToken.token = code.charAt(i);
  reusableIdentToken.step = 1;
  return reusableIdentToken;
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
    const codeUnit = code.charCodeAt(i), nextUnit = code.charCodeAt(i + 1);
    if (codeUnit === 39 || codeUnit === 34 || codeUnit === 96) {
      commitBoundary();
      i = codeUnit === 96 ? skipTemplateLiteral(code, i) : skipString(code, i, codeUnit);
      const tok = codeUnit === 39 ? "'" : codeUnit === 34 ? '"' : "`";
      updateHeaderOnToken(hdr, tok, lastToken, depth);
      lastToken = tok;
      trackJsToken(tracker, "_LIT_");
    } else if (
      (codeUnit === 47 && nextUnit === 47) ||
      (codeUnit === 60 && isHtmlOpenCommentAt(code, i)) ||
      (codeUnit === 45 && isHtmlCloseCommentAt(code, i))
    ) {
      const nl = findNextLineBreak(code, i + (codeUnit === 60 ? 4 : codeUnit === 45 ? 3 : 2));
      if (nl === -1) break;
      i = nl;
    } else if (codeUnit === 47 && nextUnit === 42) {
      const { commentEnd, boundary } = scanBlockComment(code, i, depth, hdr.waitingBody, hdr.justEndedDoWhile, lastToken, tracker, nextCodeMemo);
      if (boundary !== -1) pendingBoundary = boundary;
      i = commentEnd;
    } else if (codeUnit === 47 && isRegexAtTracker(tracker)) {
      commitBoundary();
      i = copyRegexLiteral(code, i, false).nextPos;
      updateHeaderOnToken(hdr, "/", lastToken, depth);
      lastToken = "/";
      trackJsToken(tracker, "_REGEX_");
    } else if (codeUnit === 59 || codeUnit === 10 || codeUnit === 13 || codeUnit === 8232 || codeUnit === 8233) {
      const isSemi = codeUnit === 59;
      if (depth === 0 && (isSemi || (!hdr.waitingBody && !isNewlineContinuation(code, i, lastToken, tracker, hdr.justEndedDoWhile, nextCodeMemo)))) {
        if (isSemi) {
          hdr.waitingBody = false;
          hdr.justEndedDoWhile = false;
          hasTrailingSemicolon = true;
        }
        pendingBoundary = i;
      }
      if (isSemi) {
        lastToken = ";";
        trackJsToken(tracker, ";");
      }
      i += 1;
    } else if (isSpaceCode(codeUnit)) {
      i += 1;
    } else {
      commitBoundary();
      if (codeUnit === 123 || codeUnit === 91 || codeUnit === 40) depth += 1;
      else if ((codeUnit === 125 || codeUnit === 93 || codeUnit === 41) && depth > 0) depth -= 1;
      const { token, step } = consumeIdentifierOrOp(code, i, codeUnit, nextUnit);
      updateHeaderOnToken(hdr, token, lastToken, depth);
      lastToken = token;
      trackJsToken(tracker, token);
      i += step;
    }
  }
  return { splitIndex, hasTrailingSemicolon };
}

/** Transform user code so the last expression statement gets an implicit `return`. */
export function transformAutoReturn(code: string): string {
  if (code.length <= 8192) {
    const cached = autoReturnCache.get(code);
    if (cached !== undefined) {
      autoReturnCache.delete(code);
      autoReturnCache.set(code, cached);
      return cached;
    }
  }
  const trimmed = code.trimEnd();
  let transformed = code;
  if (trimmed) {
    const { splitIndex, hasTrailingSemicolon } = findLastStatementStart(trimmed);
    if (!hasTrailingSemicolon) {
      const lastStmt = (splitIndex >= 0 ? trimmed.slice(splitIndex + 1) : trimmed).trim();
      const lastStmtCode = peekNextCodeStart(lastStmt, 0, 32);
      if (lastStmt && lastStmtCode && !NON_RETURNABLE.test(lastStmtCode)) {
        transformed = splitIndex >= 0 ? `${trimmed.slice(0, splitIndex + 1)}\nreturn ${lastStmt}` : `return ${trimmed}`;
      }
    }
  }

  if (code.length <= 8192) {
    if (autoReturnCache.size >= MAX_AUTO_RETURN_CACHE) {
      const oldestKey = autoReturnCache.keys().next().value;
      if (oldestKey !== undefined) autoReturnCache.delete(oldestKey);
    }
    autoReturnCache.set(code, transformed);
  }
  return transformed;
}
