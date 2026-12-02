/**
 * mysql-mcp — Code Mode Auto-Return Transform
 *
 * Lexical scanner that locates the last top-level statement outside strings,
 * templates, and comments and prepends `return ` when it is an expression.
 */

import { copyRegexLiteral, isRegexStart } from "./js-comment-stripper.js";

const NON_RETURNABLE =
  /^(?:return\b|throw\b|const\b|let\b|var\b|if\b|else\b|for\b|while\b|do\b|switch\b|try\b|catch\b|finally\b|class\b|function\b|async\s+function\b|[A-Za-z_$][A-Za-z0-9_$]*\s*:|\{|\})/;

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
  /^(?:\.(?!\.\.)|\?\.|\?\?|&&|\|\||=>|===?|!==?|<=|>=|[?:*/%&|^<>)\]}]|(?:in|instanceof)\b)/;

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
  const rel = code.slice(fromIdx).search(/[\r\n\u2028\u2029]/);
  return rel === -1 ? -1 : fromIdx + rel;
}

function skipTemplateLiteral(code: string, start: number): number {
  let i = start + 1;
  const braceDepth: number[] = [];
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
      } else if (c === "}") {
        if (cur <= 1) braceDepth.pop();
        else braceDepth[top] = cur - 1;
      } else if (c === "'" || c === '"') {
        i = skipString(code, i, c);
        continue;
      } else if (c === "`") {
        i = skipTemplateLiteral(code, i);
        continue;
      } else if (c === "/" && next === "/") {
        const nl = findNextLineBreak(code, i + 2);
        i = nl === -1 ? code.length : nl + 1;
        continue;
      } else if (c === "/" && next === "*") {
        const end = code.indexOf("*/", i + 2);
        i = end === -1 ? code.length : end + 2;
        continue;
      } else if (c === "/" && isRegexStart(code.slice(0, i))) {
        i = copyRegexLiteral(code, i).nextPos;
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
      i += 2;
      continue;
    }
    i += 1;
  }
  return code.length;
}

function peekNextCodeStart(code: string, start: number): string {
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
      if (nl === -1) return "";
      i = nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end === -1) return "";
      i = end + 2;
      continue;
    }
    return code.slice(i);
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

function isNewlineContinuation(code: string, nlPos: number, lastToken: string): boolean {
  if (endsWithContinuationToken(lastToken)) return true;
  const nextCode = peekNextCodeStart(code, nlPos + 1);
  return nextCode !== "" && LEADING_CONT_RE.test(nextCode);
}

function findLastStatementStart(code: string): {
  splitIndex: number;
  hasTrailingSemicolon: boolean;
} {
  let depth = 0;
  let splitIndex = -1;
  let pendingBoundary = -1;
  let hasTrailingSemicolon = false;
  let lastToken = "";
  let i = 0;
  const len = code.length;

  const commitBoundary = (): void => {
    if (pendingBoundary !== -1) {
      splitIndex = pendingBoundary;
      pendingBoundary = -1;
    }
    hasTrailingSemicolon = false;
  };

  while (i < len) {
    const ch = code.charAt(i);
    const next = code.charAt(i + 1);

    if (ch === "'" || ch === '"') {
      commitBoundary();
      i = skipString(code, i, ch);
      lastToken = ch;
    } else if (ch === "`") {
      commitBoundary();
      i = skipTemplateLiteral(code, i);
      lastToken = "`";
    } else if (ch === "/" && next === "/") {
      const nl = findNextLineBreak(code, i + 2);
      if (nl === -1) break;
      i = nl;
    } else if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
    } else if (ch === "/" && isRegexStart(code.slice(0, i))) {
      commitBoundary();
      i = copyRegexLiteral(code, i).nextPos;
      lastToken = "/";
    } else if (ch === ";" || ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") {
      const isLineBreak = ch !== ";";
      if (depth === 0 && (!isLineBreak || !isNewlineContinuation(code, i, lastToken))) {
        pendingBoundary = i;
        if (ch === ";") {
          hasTrailingSemicolon = true;
        }
      }
      if (ch === ";") lastToken = ";";
      i += 1;
    } else if (/\s/.test(ch)) {
      i += 1;
    } else {
      commitBoundary();
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if ((ch === "}" || ch === "]" || ch === ")") && depth > 0) depth -= 1;

      if (/[A-Za-z_$]/.test(ch)) {
        const match = /^[A-Za-z0-9_$]+/.exec(code.slice(i));
        lastToken = match ? match[0] : ch;
        i += lastToken.length;
      } else if ((ch === "+" && next === "+") || (ch === "-" && next === "-") || (ch === "=" && next === ">")) {
        lastToken = ch + next;
        i += 2;
      } else {
        lastToken = ch;
        i += 1;
      }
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

  const lastStmtCode = peekNextCodeStart(lastStmt, 0);
  if (!lastStmt || !lastStmtCode || NON_RETURNABLE.test(lastStmtCode)) {
    return code;
  }

  if (splitIndex >= 0) {
    const before = trimmed.slice(0, splitIndex + 1);
    return `${before}\nreturn ${lastStmt}`;
  }

  return `return ${trimmed}`;
}
