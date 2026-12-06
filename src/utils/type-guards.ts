/**
 * Shared runtime type guards that replace unsafe `as` assertions.
 */

/** [INVARIANT] Plain object (non-null, non-array). */
export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function getString(
  row: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const v = row[key];
  return typeof v === "string" ? v : fallback;
}

export function getOptionalString(
  row: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = row[key];
  return typeof v === "string" ? v : undefined;
}

export function getNumber(
  row: Record<string, unknown>,
  key: string,
  fallback = 0,
): number {
  const v = row[key];
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "bigint") {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/**
 * Safely parse numeric MySQL scalar/aggregate values (`number | bigint | numeric string`) into a finite number,
 * returning `null` for `null`, `undefined`, empty strings, objects, or non-finite values.
 */
export function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  if (typeof val === "bigint") {
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * Detect MySQL SQL syntax errors (`ER_PARSE_ERROR` / errno `1064`) for version-gated fallback queries.
 */
export function isMysqlSyntaxError(err: unknown): boolean {
  if (!isRecord(err)) return false;
  const msg = err["message"];
  return (
    err["code"] === "ER_PARSE_ERROR" ||
    err["errno"] === 1064 ||
    (typeof msg === "string" && msg.toLowerCase().includes("syntax"))
  );
}

export function getOptionalDate(
  row: Record<string, unknown>,
  key: string,
): Date | undefined {
  const v = row[key];
  return v instanceof Date ? v : undefined;
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function getErrorCode(err: unknown): string | undefined {
  if (isRecord(err)) {
    const c = err["code"];
    return typeof c === "string" ? c : undefined;
  }
  return undefined;
}

/** [INVARIANT] Array whose every element is a string. */
export function isStringArray(val: unknown): val is string[] {
  return Array.isArray(val) && val.every((v) => typeof v === "string");
}

/** [INVARIANT] Array whose every element is a plain record. */
export function isRecordArray(val: unknown): val is Record<string, unknown>[] {
  return Array.isArray(val) && val.every((v) => isRecord(v));
}

/** [INVARIANT] Any callable value. */
export function isAsyncFn(
  val: unknown,
): val is (...args: unknown[]) => Promise<unknown> {
  return typeof val === "function";
}

/** [INVARIANT] Narrow a string to a member of a readonly string list. */
export function isOneOf<T extends string>(
  val: unknown,
  allowed: readonly T[],
): val is T {
  return typeof val === "string" && allowed.some((a) => a === val);
}

/**
 * [BOUNDARY] View an object-like value as a record. Plain objects are returned by identity (callers may mutate in place);
 * arrays are shallow-copied (index keys, matching spread); non-objects yield {}.
 */
export function toRecord(val: unknown): Record<string, unknown> {
  if (isRecord(val)) return val;
  if (typeof val === "object" && val !== null) {
    return Object.fromEntries(Object.entries(val));
  }
  return {};
}

/** [BOUNDARY] Return the value when it is a string, otherwise undefined. */
export function toOptionalString(val: unknown): string | undefined {
  return typeof val === "string" ? val : undefined;
}

/** [BOUNDARY] Result envelope emitted as a JSON line by MySQL Shell scripts. */
export interface ShellJsonLine {
  success: boolean;
  result: unknown;
  error: string | undefined;
}

const SHELL_PASSWORD_PROMPT_PREFIX = "Please provide the password for ";
const ANSI_SGR_REGEX = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/** Strip optional mysqlsh `--passwords-from-stdin` prompt prefix from a stdout line. */
export function stripShellPasswordPrompt(line: string): string {
  const trimmed = line.replace(ANSI_SGR_REGEX, "").trim();
  if (!trimmed.startsWith(SHELL_PASSWORD_PROMPT_PREFIX)) {
    return trimmed;
  }
  const colonIdx = trimmed.indexOf("': ", SHELL_PASSWORD_PROMPT_PREFIX.length);
  if (colonIdx !== -1) {
    return trimmed.slice(colonIdx + 3).trim();
  }
  const endIdx = trimmed.indexOf("':", SHELL_PASSWORD_PROMPT_PREFIX.length);
  return endIdx === -1 ? trimmed : trimmed.slice(endIdx + 2).trim();
}

/** [BOUNDARY] Parse one MySQL Shell JSON output line; null if not a valid envelope. */
export function parseShellJsonLine(line: string): ShellJsonLine | null {
  const cleaned = stripShellPasswordPrompt(line);
  if (!cleaned.startsWith("{")) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    return null;
  }
  if (!isRecord(raw) || typeof raw["success"] !== "boolean") return null;
  const err = raw["error"];
  return {
    success: raw["success"],
    result: raw["result"],
    error: typeof err === "string" ? err : undefined,
  };
}
