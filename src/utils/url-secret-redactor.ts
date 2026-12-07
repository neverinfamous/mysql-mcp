/**
 * mysql-mcp - Linear O(N) URL Credential Redactor
 *
 * Extracted from log-sanitizer.ts to keep files under the 500-line ceiling.
 */

const URL_SCHEME_PREFIX_RE =
  /\b(mysql|mysqlx|postgresql|postgres|redis|rediss|mongodb\+srv|mongodb|amqp|https?|ftp):\/\/$/i;

const PORT_NUM_RE = /^\d{1,5}$/;

function isUrlBoundaryChar(ch: string): boolean {
  return (
    ch === "" ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === '"' ||
    ch === "'" ||
    ch === "<" ||
    ch === ">" ||
    ch === "(" ||
    ch === ")" ||
    ch === "[" ||
    ch === "]" ||
    ch === "," ||
    ch === ";"
  );
}

function hasPortAfterLastAt(str: string, lastAt: number, endIdx: number): boolean {
  let p = lastAt + 1;
  while (p < endIdx) {
    const ch = str.charAt(p);
    if (ch === "/" || ch === "?" || ch === "#") return false;
    if (ch === ":") {
      let d = p + 1;
      while (d < endIdx && str.charCodeAt(d) >= 48 && str.charCodeAt(d) <= 57) {
        d++;
      }
      if (d > p + 1 && d - (p + 1) <= 5) {
        const next = d < endIdx ? str.charAt(d) : "";
        if (next === "" || next === "/" || next === "?" || next === "#") {
          return true;
        }
      }
      return false;
    }
    p++;
  }
  return false;
}

function scanUrlPasswordSpan(
  str: string,
  passStart: number,
  isHttpScheme: boolean,
): { redactEnd: number } {
  let endIdx = passStart;
  let lastAt = -1;
  let firstSlash = -1;
  let firstQueryOrHash = -1;
  while (endIdx < str.length) {
    const ch = str.charAt(endIdx);
    if (isUrlBoundaryChar(ch)) break;
    if (
      ch === ":" &&
      str.startsWith("://", endIdx) &&
      URL_SCHEME_PREFIX_RE.test(str.slice(Math.max(passStart, endIdx - 12), endIdx + 3))
    ) {
      let stopPos = endIdx;
      while (stopPos > passStart && /[a-z]/i.test(str.charAt(stopPos - 1))) {
        stopPos--;
      }
      endIdx = stopPos;
      break;
    }
    if ((ch === "?" || ch === "#") && firstQueryOrHash === -1) firstQueryOrHash = endIdx;
    if (ch === "/" && firstSlash === -1 && firstQueryOrHash === -1) firstSlash = endIdx;
    if (ch === "@") lastAt = endIdx;
    endIdx++;
  }

  const firstDelim =
    firstSlash !== -1 && firstQueryOrHash !== -1
      ? Math.min(firstSlash, firstQueryOrHash)
      : firstSlash !== -1
        ? firstSlash
        : firstQueryOrHash;

  if (lastAt !== -1) {
    if (
      isHttpScheme &&
      firstDelim !== -1 &&
      lastAt > firstDelim &&
      PORT_NUM_RE.test(str.slice(passStart, firstDelim)) &&
      ((firstSlash !== -1 &&
        firstQueryOrHash !== -1 &&
        lastAt > firstQueryOrHash) ||
        (firstSlash !== -1 && lastAt === firstSlash + 1)) &&
      !hasPortAfterLastAt(str, lastAt, endIdx)
    ) {
      return { redactEnd: -1 };
    }
    return { redactEnd: lastAt >= passStart ? lastAt : -1 };
  }
  if (endIdx > passStart) {
    const tokenEnd = firstDelim !== -1 ? firstDelim : endIdx;
    const cand = str.slice(passStart, tokenEnd);
    const trailingDots = cand.endsWith("...");
    const cleanCand = trailingDots ? cand.slice(0, -3) : cand;
    if (cleanCand.length > 0 && !PORT_NUM_RE.test(cleanCand)) {
      return { redactEnd: trailingDots ? tokenEnd - 3 : tokenEnd };
    }
  }
  return { redactEnd: -1 };
}

/**
 * Redact password segments in URLs while preserving HTTP(S) `host:port` patterns when appropriate.
 */
export function redactUrlCredentials(str: string): string {
  const parts: string[] = [];
  let cursor = 0;
  let searchFrom = 0;

  while (searchFrom < str.length) {
    const schemeEnd = str.indexOf("://", searchFrom);
    if (schemeEnd === -1) break;
    const afterScheme = schemeEnd + 3;
    const prefixStart = Math.max(0, schemeEnd - 16);
    const schemeMatch = URL_SCHEME_PREFIX_RE.exec(str.slice(prefixStart, afterScheme));
    if (schemeMatch === null) {
      searchFrom = afterScheme;
      continue;
    }
    const schemeLower = schemeMatch[1]?.toLowerCase() ?? "";
    const isHttpScheme = schemeLower === "http" || schemeLower === "https";

    let colonIdx = -1;
    let i = afterScheme;
    const userLimit = Math.min(str.length, afterScheme + 64);
    while (i < userLimit) {
      const ch = str.charAt(i);
      if (ch === ":") {
        colonIdx = i;
        break;
      }
      if (isUrlBoundaryChar(ch) || ch === "/" || ch === "@" || ch === "?" || ch === "#") {
        break;
      }
      i++;
    }
    if (colonIdx === -1) {
      searchFrom = afterScheme;
      continue;
    }

    const passStart = colonIdx + 1;
    const { redactEnd } = scanUrlPasswordSpan(str, passStart, isHttpScheme);
    if (redactEnd >= passStart) {
      parts.push(str.slice(cursor, passStart), "[REDACTED]");
      cursor = redactEnd;
      searchFrom = Math.max(redactEnd + 1, afterScheme);
    } else {
      searchFrom = afterScheme;
    }
  }

  if (cursor === 0) return str;
  if (cursor < str.length) parts.push(str.slice(cursor));
  return parts.join("");
}
