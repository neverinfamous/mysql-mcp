/**
 * Incremental O(1)-per-token lexical state tracker for JavaScript `/` regex vs
 * division disambiguation and block-end detection without ConsString concatenation
 * or backward paren/brace scanning.
 */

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

type JsStackEntry = "paren_stmt" | "paren_expr" | "brace_block" | "brace_obj" | "bracket";
type JsTokenClass =
  | "start"
  | "stmt_sep"
  | "regex_op"
  | "inc_op"
  | "dot"
  | "kw_paren_stmt"
  | "kw_catch"
  | "kw_block_stmt"
  | "kw_regex"
  | "paren_stmt_close"
  | "brace_block_close"
  | "val";

export interface JsRegexTracker {
  stack: JsStackEntry[];
  last: JsTokenClass;
}

export function createJsRegexTracker(): JsRegexTracker {
  return { stack: [], last: "start" };
}

export function isRegexAtTracker(tracker: JsRegexTracker): boolean {
  const k = tracker.last;
  return (
    k === "start" ||
    k === "stmt_sep" ||
    k === "regex_op" ||
    k === "kw_regex" ||
    k === "kw_block_stmt" ||
    k === "paren_stmt_close" ||
    k === "brace_block_close"
  );
}

export function isBlockEndAtTracker(tracker: JsRegexTracker): boolean {
  return tracker.last === "brace_block_close";
}

export function trackJsToken(tracker: JsRegexTracker, token: string): void {
  if (token === "(") {
    const isStmt = tracker.last === "kw_paren_stmt" || tracker.last === "kw_catch";
    tracker.stack.push(isStmt ? "paren_stmt" : "paren_expr");
    tracker.last = "regex_op";
    return;
  }
  if (token === ")") {
    tracker.last = tracker.stack.pop() === "paren_stmt" ? "paren_stmt_close" : "val";
    return;
  }
  if (token === "{") {
    const l = tracker.last;
    const isBlock =
      l === "start" ||
      l === "stmt_sep" ||
      l === "kw_block_stmt" ||
      l === "kw_catch" ||
      l === "paren_stmt_close" ||
      l === "brace_block_close";
    tracker.stack.push(isBlock ? "brace_block" : "brace_obj");
    tracker.last = isBlock ? "stmt_sep" : "regex_op";
    return;
  }
  if (token === "}") {
    tracker.last = tracker.stack.pop() === "brace_block" ? "brace_block_close" : "val";
    return;
  }
  if (token === "[") {
    tracker.stack.push("bracket");
    tracker.last = "regex_op";
    return;
  }
  if (token === "]") {
    tracker.stack.pop();
    tracker.last = "val";
    return;
  }
  if (token === ";") {
    tracker.last = "stmt_sep";
    return;
  }
  if (token === ".") {
    tracker.last = "dot";
    return;
  }
  if (token === "++" || token === "--") {
    tracker.last = "inc_op";
    return;
  }
  if (token.length === 1 && ",?:!=&|^~*/%<>+-".includes(token)) {
    tracker.last = "regex_op";
    return;
  }
  if (tracker.last !== "dot") {
    if (token === "catch") tracker.last = "kw_catch";
    else if (PAREN_STMT_KEYWORDS.has(token)) tracker.last = "kw_paren_stmt";
    else if (BLOCK_STMT_KEYWORDS.has(token)) tracker.last = "kw_block_stmt";
    else if (REGEX_PRECEDING_KEYWORDS.has(token)) tracker.last = "kw_regex";
    else tracker.last = "val";
    return;
  }
  tracker.last = "val";
}

function isIdentCharCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

export function trackJsPlainSlice(
  tracker: JsRegexTracker,
  source: string,
  start: number,
  end: number,
): void {
  let i = start;
  while (i < end) {
    const code = source.charCodeAt(i);
    if (code <= 32 || code === 160) {
      i++;
      continue;
    }
    if (isIdentCharCode(code)) {
      let j = i + 1;
      while (j < end && isIdentCharCode(source.charCodeAt(j))) j++;
      trackJsToken(tracker, source.slice(i, j));
      i = j;
      continue;
    }
    const ch = source[i] ?? "";
    const next = i + 1 < end ? (source[i + 1] ?? "") : "";
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      trackJsToken(tracker, ch + next);
      i += 2;
      continue;
    }
    trackJsToken(tracker, ch);
    i++;
  }
}
