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
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) {
    return Number(v);
  }
  return fallback;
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

/** [BOUNDARY] Parse one MySQL Shell JSON output line; null if not a valid envelope. */
export function parseShellJsonLine(line: string): ShellJsonLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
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
