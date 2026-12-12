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

function trackJsCharCode(tracker: JsRegexTracker, code: number): void {
  switch (code) {
    case 40: {
      const isStmt = tracker.last === "kw_paren_stmt" || tracker.last === "kw_catch";
      tracker.stack.push(isStmt ? "paren_stmt" : "paren_expr");
      tracker.last = "regex_op";
      return;
    }
    case 41:
      tracker.last = tracker.stack.pop() === "paren_stmt" ? "paren_stmt_close" : "val";
      return;
    case 123: {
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
    case 125:
      tracker.last = tracker.stack.pop() === "brace_block" ? "brace_block_close" : "val";
      return;
    case 91:
      tracker.stack.push("bracket");
      tracker.last = "regex_op";
      return;
    case 93:
      tracker.stack.pop();
      tracker.last = "val";
      return;
    case 59:
      tracker.last = "stmt_sep";
      return;
    case 46:
      tracker.last = "dot";
      return;
    case 44:
    case 63:
    case 58:
    case 33:
    case 61:
    case 38:
    case 124:
    case 94:
    case 126:
    case 42:
    case 47:
    case 37:
    case 60:
    case 62:
    case 43:
    case 45:
      tracker.last = "regex_op";
      return;
    default:
      tracker.last = "val";
  }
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
      // [INVARIANT]: Length 7 is coupled to the longest keyword ("finally") across *_KEYWORDS.
      if ((code >= 48 && code <= 57) || j - i > 7) {
        tracker.last = "val";
      } else {
        trackJsToken(tracker, source.slice(i, j));
      }
      i = j;
      continue;
    }
    if ((code === 43 || code === 45) && i + 1 < end && source.charCodeAt(i + 1) === code) {
      tracker.last = "inc_op";
      i += 2;
      continue;
    }
    trackJsCharCode(tracker, code);
    i++;
  }
}
