/**
 * mysql-mcp - JavaScript Comment Stripper
 *
 * Single-pass lexical scanner that strips JavaScript line and block comments
 * while preserving string literals, regex literals, and template expressions.
 */

function copyQuotedLiteral(
  source: string,
  start: number,
  quote: string,
): { text: string; nextPos: number } {
  let out = quote;
  let i = start + 1;
  while (i < source.length) {
    const c = source[i] ?? "";
    out += c;
    i++;
    if (c === "\\" && i < source.length) {
      out += source[i] ?? "";
      i++;
      continue;
    }
    if (c === quote) {
      break;
    }
  }
  return { text: out, nextPos: i };
}

function copyTemplateBody(
  source: string,
  start: number,
  braceDepthStack: number[],
): { text: string; nextPos: number; openedExpr: boolean } {
  let out = "";
  let i = start;
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      out += ch;
      i++;
      if (i < source.length) {
        out += source[i] ?? "";
        i++;
      }
      continue;
    }
    if (ch === "`") {
      return { text: out + ch, nextPos: i + 1, openedExpr: false };
    }
    if (ch === "$" && source[i + 1] === "{") {
      braceDepthStack.push(1);
      return { text: out + "${", nextPos: i + 2, openedExpr: true };
    }
    out += ch;
    i++;
  }
  return { text: out, nextPos: i, openedExpr: false };
}

const REGEX_KEYWORD_BEFORE_PAREN_RE =
  /(?:^|[^a-zA-Z0-9_$.])(?:if|while|for|with|catch|switch)$/;

function isStatementParenEnd(trimmed: string): boolean {
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed.charAt(i);
    if (ch === ")") {
      depth++;
    } else if (ch === "(") {
      depth--;
      if (depth === 0) {
        return REGEX_KEYWORD_BEFORE_PAREN_RE.test(
          trimmed.slice(0, i).trimEnd(),
        );
      }
    }
  }
  return false;
}

const STATEMENT_BLOCK_PREFIX_RE =
  /(?:^|[;{]|[^a-zA-Z0-9_$](?:else|do|try|catch|finally))$/;

export function isStatementBlockEnd(trimmed: string): boolean {
  let depth = 0;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed.charAt(i);
    if (ch === "}") {
      depth++;
    } else if (ch === "{") {
      depth--;
      if (depth === 0) {
        const beforeBrace = trimmed.slice(0, i).trimEnd();
        if (beforeBrace === "" || STATEMENT_BLOCK_PREFIX_RE.test(beforeBrace)) {
          return true;
        }
        if (beforeBrace.endsWith(")")) {
          return isStatementParenEnd(beforeBrace);
        }
        return false;
      }
    }
  }
  return false;
}

export function isRegexStart(preceding: string): boolean {
  const trimmed = preceding.trimEnd();
  if (trimmed === "") return true;
  const last = trimmed[trimmed.length - 1] ?? "";
  if (last === ")") {
    return isStatementParenEnd(trimmed);
  }
  if (last === "}") {
    return isStatementBlockEnd(trimmed);
  }
  if (last === "+" || last === "-") {
    const prev = trimmed.length >= 2 ? (trimmed[trimmed.length - 2] ?? "") : "";
    if (prev === last) return false;
    return true;
  }
  if ("([,{;:?!=&|^~*/%<>".includes(last)) {
    return true;
  }
  return /(?:^|[^a-zA-Z0-9_$])(?:return|throw|case|in|of|typeof|void|delete|await|yield|else|do)$/.test(
    trimmed,
  );
}

export function copyRegexLiteral(
  source: string,
  start: number,
): { text: string; nextPos: number } {
  let out = "/";
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i] ?? "";
    out += ch;
    i++;
    if (ch === "\\" && i < source.length) {
      out += source[i] ?? "";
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
      while (i < source.length && /[a-zA-Z]/.test(source[i] ?? "")) {
        out += source[i] ?? "";
        i++;
      }
      break;
    }
    if (ch === "\n" || ch === "\r") break;
  }
  return { text: out, nextPos: i };
}

function advanceTemplateBrace(
  source: string,
  pos: number,
  ch: string,
  braceDepthStack: number[],
  preserveLiterals: boolean,
): { text: string; nextPos: number; structuralToken: string } | null {
  if (braceDepthStack.length === 0) return null;
  const topIdx = braceDepthStack.length - 1;
  const depth = braceDepthStack[topIdx] ?? 1;
  if (ch === "{") {
    braceDepthStack[topIdx] = depth + 1;
    return { text: ch, nextPos: pos + 1, structuralToken: ch };
  }
  if (ch !== "}") return null;
  if (depth > 1) {
    braceDepthStack[topIdx] = depth - 1;
    return { text: ch, nextPos: pos + 1, structuralToken: ch };
  }
  braceDepthStack.pop();
  const res = copyTemplateBody(source, pos + 1, braceDepthStack);
  return {
    text: preserveLiterals ? ch + res.text : "} ",
    nextPos: res.nextPos,
    structuralToken: res.openedExpr ? ") ` (" : ") ` ",
  };
}

function skipJsBlockComment(source: string, start: number): { text: string; nextPos: number } {
  let out = "";
  let i = start + 2;
  while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
    if (source[i] === "\n") out += "\n";
    i++;
  }
  return { text: out + " ", nextPos: i + 2 };
}

function scanJsSource(source: string, preserveLiterals: boolean): string {
  let out = "";
  let structural = "";
  const len = source.length;
  let i = 0;
  const braceDepthStack: number[] = [];

  while (i < len) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    const templateStep = advanceTemplateBrace(
      source,
      i,
      ch,
      braceDepthStack,
      preserveLiterals,
    );
    if (templateStep !== null) {
      out += templateStep.text;
      structural += templateStep.structuralToken;
      i = templateStep.nextPos;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const res = copyQuotedLiteral(source, i, ch);
      out += preserveLiterals ? res.text : " ";
      structural += " _LIT_ ";
      i = res.nextPos;
      continue;
    }
    if (ch === "`") {
      const res = copyTemplateBody(source, i + 1, braceDepthStack);
      out += preserveLiterals ? "`" + res.text : " ";
      structural += res.openedExpr ? "(" : " ` ";
      i = res.nextPos;
      continue;
    }
    if (ch === "/" && next === "*") {
      const res = skipJsBlockComment(source, i);
      out += res.text;
      structural += res.text;
      i = res.nextPos;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (
        i < len &&
        source[i] !== "\n" &&
        source[i] !== "\r" &&
        source[i] !== "\u2028" &&
        source[i] !== "\u2029"
      ) {
        i++;
      }
      continue;
    }
    if (ch === "/" && isRegexStart(structural)) {
      const res = copyRegexLiteral(source, i);
      out += preserveLiterals ? res.text : " ";
      structural += " _REGEX_ ";
      i = res.nextPos;
      continue;
    }
    out += ch;
    structural += ch;
    i++;
  }

  return out;
}

/**
 * Strip JavaScript block and line comments via a single-pass lexical scanner
 * preserving string literals, regex literals, and `${...}` template expressions.
 */
export function stripJsCommentsPreserveStrings(source: string): string {
  return scanJsSource(source, true);
}

/**
 * Strip JavaScript comments as well as string, template quasi, and regex literal
 * bodies (while keeping `${...}` expressions intact) for identifier-level scanning.
 */
export function stripJsCommentsAndLiterals(source: string): string {
  return scanJsSource(source, false);
}
