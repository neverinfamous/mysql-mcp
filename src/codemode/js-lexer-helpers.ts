/**
 * mysql-mcp — Shared JavaScript Lexical Helpers
 *
 * Annex B HTML comment (`<!--`, `-->`) detection and single/double-quoted
 * string literal boundary scanning shared by the comment stripper and
 * auto-return transform.
 */

export function isJsLineBreakCode(code: number): boolean {
  return code === 10 || code === 13 || code === 8232 || code === 8233;
}

export function isJsSpaceCode(code: number): boolean {
  return (
    code === 32 ||
    (code >= 9 && code <= 13) ||
    code === 160 ||
    code === 65279 ||
    code === 8232 ||
    code === 8233
  );
}

/**
 * Return true when `source` has an Annex B `<!--` HTML-open comment at `idx`.
 */
export function isHtmlOpenCommentAt(source: string, idx: number): boolean {
  return (
    source.charCodeAt(idx) === 60 && // <
    source.charCodeAt(idx + 1) === 33 && // !
    source.charCodeAt(idx + 2) === 45 && // -
    source.charCodeAt(idx + 3) === 45 // -
  );
}

/**
 * Return true when `source` has an Annex B `-->` HTML-close comment at `idx`
 * preceded only by optional horizontal whitespace/block comments on the current line.
 */
export function isHtmlCloseCommentAt(source: string, idx: number): boolean {
  if (
    source.charCodeAt(idx) !== 45 || // -
    source.charCodeAt(idx + 1) !== 45 || // -
    source.charCodeAt(idx + 2) !== 62 // >
  ) {
    return false;
  }
  let j = idx - 1;
  while (j >= 0) {
    const ch = source.charCodeAt(j);
    if (isJsLineBreakCode(ch)) return true;
    if (ch === 32 || ch === 9 || ch === 11 || ch === 12 || ch === 160 || ch === 65279) {
      j--;
      continue;
    }
    if (ch === 47 && j >= 1 && source.charCodeAt(j - 1) === 42) {
      const openIdx = source.lastIndexOf("/*", j - 2);
      if (openIdx === -1) return false;
      for (let k = openIdx + 2; k < j - 1; k++) {
        if (isJsLineBreakCode(source.charCodeAt(k))) return true;
      }
      j = openIdx - 1;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Scan a single- or double-quoted JS string literal starting at `start`.
 * Terminates on matching quote or unescaped line terminator (`\n`, `\r`, `\u2028`, `\u2029`),
 * preserving `\\\n` / `\\\r\n` line continuations.
 */
export function scanQuotedStringEnd(
  source: string,
  start: number,
  quoteCode: number,
): number {
  let i = start + 1;
  while (i < source.length) {
    const c = source.charCodeAt(i);
    if (c === 92) {
      // Backslash escape or line continuation (`\` + `\r\n` / `\n`)
      if (i + 1 < source.length) {
        if (source.charCodeAt(i + 1) === 13 && source.charCodeAt(i + 2) === 10) {
          i += 3;
          continue;
        }
        i += 2;
        continue;
      }
      return i + 1;
    }
    if (c === quoteCode) {
      return i + 1;
    }
    if (isJsLineBreakCode(c)) {
      return i;
    }
    i++;
  }
  return i;
}
