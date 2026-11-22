/**
 * mysql-mcp — Code Mode Auto-Return Transform
 *
 * Lexical scanner that locates the last top-level statement outside strings,
 * templates, and comments and prepends `return ` when it is an expression.
 */

const NON_RETURNABLE =
  /^(?:return\b|throw\b|const\s|let\s|var\s|if\b|else\b|for\b|while\b|do\b|switch\b|try\b|catch\b|finally\b|class\s|function\s|function\*|async\s+function\b|[A-Za-z_$][A-Za-z0-9_$]*\s*:|\{|\})/;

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

function skipTemplateLiteral(code: string, start: number): number {
  let i = start + 1;
  const braceDepth: number[] = [];
  while (i < code.length) {
    const c = code.charAt(i);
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
      }
      i += 1;
      continue;
    }
    if (c === "`") {
      return i + 1;
    }
    if (c === "$" && code.charAt(i + 1) === "{") {
      braceDepth.push(1);
      i += 2;
      continue;
    }
    i += 1;
  }
  return code.length;
}

function findLastStatementStart(code: string): {
  splitIndex: number;
  hasTrailingSemicolon: boolean;
} {
  let depth = 0;
  let splitIndex = -1;
  let pendingBoundary = -1;
  let hasTrailingSemicolon = false;
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code.charAt(i);
    const next = code.charAt(i + 1);

    if (ch === "'" || ch === '"') {
      if (pendingBoundary !== -1) {
        splitIndex = pendingBoundary;
        pendingBoundary = -1;
      }
      i = skipString(code, i, ch);
      hasTrailingSemicolon = false;
    } else if (ch === "`") {
      if (pendingBoundary !== -1) {
        splitIndex = pendingBoundary;
        pendingBoundary = -1;
      }
      i = skipTemplateLiteral(code, i);
      hasTrailingSemicolon = false;
    } else if (ch === "/" && next === "/") {
      const nl = code.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl + 1;
    } else if (ch === "/" && next === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
    } else {
      if (ch === "{" || ch === "[" || ch === "(") depth += 1;
      else if ((ch === "}" || ch === "]" || ch === ")") && depth > 0) depth -= 1;

      if (depth === 0 && (ch === ";" || ch === "\n")) {
        pendingBoundary = i;
        if (ch === ";") {
          hasTrailingSemicolon = true;
        }
      } else if (!/\s/.test(ch)) {
        if (pendingBoundary !== -1) {
          splitIndex = pendingBoundary;
          pendingBoundary = -1;
        }
        hasTrailingSemicolon = false;
      }
      i += 1;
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

  if (!lastStmt || NON_RETURNABLE.test(lastStmt)) {
    return code;
  }

  if (splitIndex >= 0) {
    const before = trimmed.slice(0, splitIndex + 1);
    return `${before}\nreturn ${lastStmt}`;
  }

  return `return ${trimmed}`;
}
