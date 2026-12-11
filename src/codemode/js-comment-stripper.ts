/**
 * mysql-mcp - JavaScript Comment Stripper
 *
 * Single-pass lexical scanner that strips JavaScript line and block comments
 * while preserving string literals, regex literals, and template expressions.
 */

import {
  createJsRegexTracker as createJsRegexTrackerImported,
  isRegexAtTracker as isRegexAtTrackerImported,
  trackJsPlainSlice as trackJsPlainSliceImported,
  trackJsToken as trackJsTokenImported,
  type JsRegexTracker,
} from "./js-regex-tracker.js";
import {
  isHtmlCloseCommentAt as isHtmlCloseCommentAtImported,
  isHtmlOpenCommentAt as isHtmlOpenCommentAtImported,
  scanQuotedStringEnd as scanQuotedStringEndImported,
} from "./js-lexer-helpers.js";

const createJsRegexTracker = createJsRegexTrackerImported;
const isRegexAtTracker = isRegexAtTrackerImported;
const localTrackJsPlainSlice = trackJsPlainSliceImported;
const trackJsToken = trackJsTokenImported;
const isHtmlCloseCommentAt = isHtmlCloseCommentAtImported;
const isHtmlOpenCommentAt = isHtmlOpenCommentAtImported;
const scanQuotedStringEnd = scanQuotedStringEndImported;

function copyQuotedLiteral(
  source: string,
  start: number,
  emitText: boolean,
): { text: string; nextPos: number } {
  const nextPos = scanQuotedStringEnd(source, start, source.charCodeAt(start));
  return { text: emitText ? source.slice(start, nextPos) : "", nextPos };
}

function copyTemplateBody(
  source: string,
  start: number,
  braceDepthStack: number[],
  emitText: boolean,
): { text: string; nextPos: number; openedExpr: boolean } {
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += i + 1 < source.length ? 2 : 1;
      continue;
    }
    if (ch === "`") {
      const nextPos = i + 1;
      return { text: emitText ? source.slice(start, nextPos) : "", nextPos, openedExpr: false };
    }
    if (ch === "$" && source[i + 1] === "{") {
      braceDepthStack.push(1);
      const nextPos = i + 2;
      return { text: emitText ? source.slice(start, nextPos) : "", nextPos, openedExpr: true };
    }
    i++;
  }
  return { text: emitText ? source.slice(start, i) : "", nextPos: i, openedExpr: false };
}

const PAREN_STMT_KEYWORDS = new Set([
  "if",
  "while",
  "for",
  "with",
  "catch",
  "switch",
]);

const BLOCK_STMT_KEYWORDS = new Set([
  "else",
  "do",
  "try",
  "catch",
  "finally",
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
]);

function skipWsBackward(str: string, from: number): number {
  let i = from;
  while (i >= 0) {
    const c = str.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 11) break;
    i--;
  }
  return i;
}

function extractTrailingWord(
  str: string,
  endIdx: number,
): { word: string; prevIdx: number } {
  let i = endIdx;
  while (i >= 0) {
    const c = str.charCodeAt(i);
    const isWord =
      (c >= 97 && c <= 122) ||
      (c >= 65 && c <= 90) ||
      (c >= 48 && c <= 57) ||
      c === 95 ||
      c === 36;
    if (!isWord) break;
    i--;
  }
  return { word: str.slice(i + 1, endIdx + 1), prevIdx: i };
}

function isStatementParenEndAt(str: string, closeIdx: number): boolean {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = str.charAt(i);
    if (ch === ")") {
      depth++;
    } else if (ch === "(") {
      depth--;
      if (depth === 0) {
        const kwEnd = skipWsBackward(str, i - 1);
        if (kwEnd < 0) return false;
        const { word, prevIdx } = extractTrailingWord(str, kwEnd);
        if (!PAREN_STMT_KEYWORDS.has(word)) return false;
        return prevIdx < 0 || str[prevIdx] !== ".";
      }
    }
  }
  return false;
}

function isStatementBlockEndAt(str: string, closeIdx: number): boolean {
  let depth = 0;
  for (let i = closeIdx; i >= 0; i--) {
    const ch = str.charAt(i);
    if (ch === "}") {
      depth++;
    } else if (ch === "{") {
      depth--;
      if (depth === 0) {
        const prevEnd = skipWsBackward(str, i - 1);
        if (prevEnd < 0) return true;
        const prevCh = str[prevEnd] ?? "";
        if (prevCh === ";" || prevCh === "{") return true;
        if (prevCh === ")") return isStatementParenEndAt(str, prevEnd);
        const { word } = extractTrailingWord(str, prevEnd);
        return BLOCK_STMT_KEYWORDS.has(word);
      }
    }
  }
  return false;
}

export function isStatementBlockEnd(trimmed: string): boolean {
  return isStatementBlockEndAt(trimmed, trimmed.length - 1);
}

export function isRegexStart(preceding: string): boolean {
  const end = skipWsBackward(preceding, preceding.length - 1);
  if (end < 0) return true;
  const last = preceding[end] ?? "";
  if (last === ")") {
    return isStatementParenEndAt(preceding, end);
  }
  if (last === "}") {
    return isStatementBlockEndAt(preceding, end);
  }
  if (last === "+" || last === "-") {
    const prev = end >= 1 ? (preceding[end - 1] ?? "") : "";
    return prev !== last;
  }
  if ("([,{;:?!=&|^~*/%<>".includes(last)) {
    return true;
  }
  const { word } = extractTrailingWord(preceding, end);
  return REGEX_PRECEDING_KEYWORDS.has(word);
}

const REGEX_FLAG_CHAR_RE = /[a-zA-Z]/;

export function copyRegexLiteral(
  source: string,
  start: number,
  emitText = true,
): { text: string; nextPos: number } {
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    i++;
    if (ch === "\\" && i < source.length) {
      i++;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "]") {
      inClass = false;
      continue;
    }
    if (ch === "/" && !inClass) {
      while (i < source.length && REGEX_FLAG_CHAR_RE.test(source[i] ?? "")) {
        i++;
      }
      break;
    }
    if (ch === "\n" || ch === "\r") break;
  }
  return { text: emitText ? source.slice(start, i) : "", nextPos: i };
}

function advanceTemplateBrace(
  source: string,
  pos: number,
  ch: string,
  braceDepthStack: number[],
  tracker: JsRegexTracker,
  emitPreserve: boolean,
): { text: string; stripText: string; nextPos: number } | null {
  if (braceDepthStack.length === 0) return null;
  const topIdx = braceDepthStack.length - 1;
  const depth = braceDepthStack[topIdx] ?? 1;
  if (ch === "{") {
    braceDepthStack[topIdx] = depth + 1;
    trackJsToken(tracker, ch);
    return { text: ch, stripText: ch, nextPos: pos + 1 };
  }
  if (ch !== "}") return null;
  if (depth > 1) {
    braceDepthStack[topIdx] = depth - 1;
    trackJsToken(tracker, ch);
    return { text: ch, stripText: ch, nextPos: pos + 1 };
  }
  braceDepthStack.pop();
  const res = copyTemplateBody(source, pos + 1, braceDepthStack, emitPreserve);
  trackJsToken(tracker, ")");
  trackJsToken(tracker, res.openedExpr ? "(" : "_LIT_");
  return {
    text: emitPreserve ? ch + res.text : "",
    stripText: "} ",
    nextPos: res.nextPos,
  };
}

function skipJsBlockComment(source: string, start: number): { text: string; nextPos: number } {
  const closeIdx = source.indexOf("*/", start + 2);
  const end = closeIdx === -1 ? source.length : closeIdx;
  const nextPos = closeIdx === -1 ? source.length : closeIdx + 2;
  let nlIdx = source.indexOf("\n", start + 2);
  if (nlIdx === -1 || nlIdx >= end) {
    return { text: " ", nextPos };
  }
  let count = 0;
  while (nlIdx !== -1 && nlIdx < end) {
    count++;
    nlIdx = source.indexOf("\n", nlIdx + 1);
  }
  return { text: "\n".repeat(count) + " ", nextPos };
}

function findNextJsLineBreak(source: string, start: number): number {
  for (let i = start; i < source.length; i++) {
    const c = source[i];
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") {
      return i;
    }
  }
  return source.length;
}

const VALIDATION_UNICODE_ESCAPE_RE = /\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}|\\x[0-9a-fA-F]{2}/i;

interface JsScanState {
  source: string;
  emitPreserve: boolean;
  emitStrip: boolean;
  trackUnicodeEscape: boolean;
  hasUnicodeEscape: boolean;
  preserveParts: string[];
  stripParts: string[];
  chunkStart: number;
  tracker: JsRegexTracker;
  braceDepthStack: number[];
}

function flushJsPlain(state: JsScanState, endIdx: number, hasSlash: boolean): void {
  if (endIdx <= state.chunkStart) return;
  if (state.trackUnicodeEscape && !state.hasUnicodeEscape) {
    const bsIdx = state.source.indexOf("\\", state.chunkStart);
    if (bsIdx !== -1 && bsIdx < endIdx && VALIDATION_UNICODE_ESCAPE_RE.test(state.source.slice(bsIdx, endIdx))) {
      state.hasUnicodeEscape = true;
    }
  }
  if (state.emitPreserve || state.emitStrip) {
    const chunk = state.source.slice(state.chunkStart, endIdx);
    if (state.emitPreserve) state.preserveParts.push(chunk);
    if (state.emitStrip) state.stripParts.push(chunk);
  }
  if (hasSlash) {
    localTrackJsPlainSlice(state.tracker, state.source, state.chunkStart, endIdx);
  }
}

function emitJsToken(
  state: JsScanState,
  pos: number,
  nextPos: number,
  preserveText: string,
  stripText: string,
  tokenKind: string | null,
  hasSlash: boolean,
): number {
  flushJsPlain(state, pos, hasSlash);
  if (state.emitPreserve) state.preserveParts.push(preserveText);
  if (state.emitStrip && stripText !== "") state.stripParts.push(stripText);
  if (
    state.trackUnicodeEscape &&
    !state.hasUnicodeEscape &&
    stripText !== "" &&
    stripText !== " " &&
    stripText.includes("\\") &&
    VALIDATION_UNICODE_ESCAPE_RE.test(stripText)
  ) {
    state.hasUnicodeEscape = true;
  }
  if (hasSlash && tokenKind !== null) trackJsToken(state.tracker, tokenKind);
  state.chunkStart = nextPos;
  return nextPos;
}

function finalizeJsScanResult(
  state: JsScanState,
  emitPreserve: boolean,
  emitStrip: boolean,
): { preserveStrings: string; nonLiteral: string; hasUnicodeEscape: boolean } {
  const preserveStrings = !emitPreserve
    ? ""
    : state.chunkStart === 0 && state.preserveParts.length <= 1
      ? (state.preserveParts[0] ?? "")
      : state.preserveParts.join("");
  const nonLiteral = !emitStrip
    ? ""
    : state.chunkStart === 0 && state.stripParts.length <= 1
      ? (state.stripParts[0] ?? "")
      : state.stripParts.join("");
  return { preserveStrings, nonLiteral, hasUnicodeEscape: state.hasUnicodeEscape };
}

function scanJsSourcePass(
  source: string,
  emitPreserve: boolean,
  emitStrip: boolean,
  trackUnicodeEscape = false,
): { preserveStrings: string; nonLiteral: string; hasUnicodeEscape: boolean } {
  const hasSlash = source.includes("/");
  const state: JsScanState = {
    source,
    emitPreserve,
    emitStrip,
    trackUnicodeEscape,
    hasUnicodeEscape: false,
    preserveParts: [],
    stripParts: [],
    chunkStart: 0,
    tracker: createJsRegexTracker(),
    braceDepthStack: [],
  };
  const len = source.length;
  let i = 0;
  while (i < len) {
    const code = source.charCodeAt(i);
    if (state.braceDepthStack.length > 0 && (code === 123 || code === 125)) {
      flushJsPlain(state, i, hasSlash);
      state.chunkStart = i;
      const step = advanceTemplateBrace(
        source,
        i,
        code === 123 ? "{" : "}",
        state.braceDepthStack,
        state.tracker,
        state.emitPreserve,
      );
      if (step !== null) {
        i = emitJsToken(state, i, step.nextPos, step.text, step.stripText, null, hasSlash);
        continue;
      }
    }
    if (code === 39 || code === 34) {
      const res = copyQuotedLiteral(source, i, state.emitPreserve);
      i = emitJsToken(state, i, res.nextPos, res.text, " ", "_LIT_", hasSlash);
    } else if (code === 96) {
      const res = copyTemplateBody(source, i + 1, state.braceDepthStack, state.emitPreserve);
      i = emitJsToken(state, i, res.nextPos, state.emitPreserve ? "`" + res.text : "", " ", res.openedExpr ? "(" : "_LIT_", hasSlash);
    } else if (
      (code === 60 && isHtmlOpenCommentAt(source, i)) ||
      (code === 45 && isHtmlCloseCommentAt(source, i))
    ) {
      flushJsPlain(state, i, hasSlash);
      i = findNextJsLineBreak(source, i + (code === 60 ? 4 : 3));
      state.chunkStart = i;
    } else if (code === 47) {
      const nextCode = source.charCodeAt(i + 1);
      if (nextCode === 42) {
        const res = skipJsBlockComment(source, i);
        i = emitJsToken(state, i, res.nextPos, res.text, res.text, null, hasSlash);
      } else if (nextCode === 47) {
        flushJsPlain(state, i, hasSlash);
        i = findNextJsLineBreak(source, i + 2);
        state.chunkStart = i;
      } else {
        flushJsPlain(state, i, hasSlash);
        state.chunkStart = i;
        if (isRegexAtTracker(state.tracker)) {
          const res = copyRegexLiteral(source, i, state.emitPreserve);
          i = emitJsToken(state, i, res.nextPos, res.text, " ", "_REGEX_", hasSlash);
        } else {
          i++;
        }
      }
    } else {
      i++;
    }
  }
  flushJsPlain(state, len, hasSlash);
  return finalizeJsScanResult(state, emitPreserve, emitStrip);
}

/**
 * Strip JavaScript block and line comments via a single-pass lexical scanner
 * preserving string literals, regex literals, and `${...}` template expressions.
 */
export function stripJsCommentsPreserveStrings(source: string): string {
  if (!source.includes("/") && !source.includes("<!--") && !source.includes("-->")) {
    return source;
  }
  return scanJsSourcePass(source, true, false).preserveStrings;
}

/**
 * Single-pass validation helper returning `preserveStrings` plus whether any
 * non-literal token contains a Unicode/hex escape sequence (`\u...` / `\x...`).
 */
export function stripJsCommentsForValidation(source: string): {
  preserveStrings: string;
  hasUnicodeEscape: boolean;
} {
  if (
    !source.includes("/") &&
    !source.includes("\\") &&
    !source.includes("<!--") &&
    !source.includes("-->")
  ) {
    return { preserveStrings: source, hasUnicodeEscape: false };
  }
  return scanJsSourcePass(source, true, false, true);
}
