/**
 * Pooled SQL Safety Helpers
 *
 * Extracted from validation.ts to keep files under the 500-line ceiling.
 */

export const POOLED_SESSION_STATE_KEYWORDS = new Set([
  "USE",
  "SET",
  "LOCK",
  "UNLOCK",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "START",
  "BEGIN",
  "XA",
]);

/** Return true if non-whitespace tokens (even parenthesized) follow a top-level semicolon. */
export function hasContentAfterTopLevelSemicolon(sanitizedSql: string): boolean {
  let depth = 0;
  let seenSemi = false;
  for (let i = 0; i < sanitizedSql.length; i++) {
    const code = sanitizedSql.charCodeAt(i);
    if (seenSemi) {
      if (
        code !== 32 &&
        code !== 9 &&
        code !== 10 &&
        code !== 13 &&
        code !== 12 &&
        code !== 11 &&
        code !== 59
      ) {
        return true;
      }
      continue;
    }
    if (code === 40) {
      depth++;
    } else if (code === 41) {
      if (depth > 0) depth--;
    } else if (code === 59 && depth === 0) {
      seenSemi = true;
    }
  }
  return false;
}

/** Return true if top-level tokens represent CREATE [OR REPLACE] TEMPORARY TABLE. */
export function isCreateTemporaryTable(topTokens: readonly string[]): boolean {
  if (topTokens[0] !== "CREATE") return false;
  let idx = 1;
  if (topTokens[idx] === "OR" && topTokens[idx + 1] === "REPLACE") idx += 2;
  return topTokens[idx] === "TEMPORARY" && topTokens[idx + 1] === "TABLE";
}
