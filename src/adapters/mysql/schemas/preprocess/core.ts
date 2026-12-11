/**
 * Core table, database, index, and query parameter preprocessors.
 */

import { toRecord } from "../../../../utils/type-guards.js";

export const MAX_PREPROCESS_STRING_BYTES = 1_048_576;

export function setOwnProp(
  out: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key === "__proto__") {
    Object.defineProperty(out, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    out[key] = value;
  }
}

export function copyWithoutAliases(
  src: Record<string, unknown>,
  aliases: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k in src) {
    if (Object.hasOwn(src, k) && !aliases.has(k)) {
      setOwnProp(out, k, src[k]);
    }
  }
  return out;
}

export function safePreprocessJsonParse(raw: string): unknown {
  if (raw.length > MAX_PREPROCESS_STRING_BYTES) {
    throw new Error("Input JSON string exceeds maximum allowed length");
  }
  return JSON.parse(raw) as unknown;
}

const MAX_PREPROCESS_CSV_ITEMS = 1024;

export function safePreprocessCsvSplit(raw: string): string[] {
  if (raw.length > MAX_PREPROCESS_STRING_BYTES) {
    return [raw];
  }
  return raw.includes(",")
    ? raw.split(",", MAX_PREPROCESS_CSV_ITEMS + 1).map((s) => s.trim())
    : [raw];
}

export function defaultToEmpty(input: unknown): unknown {
  return input ?? {};
}

export function coerceBooleanFlag(val: unknown): unknown {
  if (typeof val === "string") {
    const lower = val.toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return val;
}

/** Return false if a formatted JSON path contains malformed brackets, numeric dot legs, or trailing `**`. */
export function isValidJsonPathSyntax(formatted: string): boolean {
  return !(
    /\[[^\d*"']+\]/.test(formatted) ||
    /\.\d/.test(formatted) ||
    formatted.trim().endsWith("**")
  );
}

export function ensureJsonPath(p: string | undefined): string | undefined;
export function ensureJsonPath(p: string): string;
export function ensureJsonPath(p: string | undefined): string | undefined {
  if (!p) return p;

  let formatted = p;
  if (!formatted.startsWith("$")) {
    formatted = formatted.startsWith("[") ? "$" + formatted : "$." + formatted;
  }

  return formatted;
}

export function preprocessDatabaseParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };
  if (result["database"] === undefined) {
    if (result["db"] !== undefined) result["database"] = result["db"];
    else if (result["schema"] !== undefined) result["database"] = result["schema"];
  }
  return result;
}

const READONLY_ALIAS_KEYS = ["readonly", "readOnly", "read_only"] as const;
const READONLY_STRIP_SET: ReadonlySet<string> = new Set(["readOnly", "read_only"]);
const READONLY_ALL_STRIP_SET: ReadonlySet<string> = new Set([
  "readonly",
  "readOnly",
  "read_only",
]);

export function preprocessExecuteCodeParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input ?? {};
  }
  const raw = toRecord(input);

  // [INVARIANT]: Fail-closed readonly precedence — any true across readonly/readOnly/read_only wins over false; non-booleans pass through for Zod rejection.
  let hasTrue = false;
  let hasExplicitFalse = false;
  let invalidReadonlyVal: unknown;
  let hasInvalid = false;

  for (const key of READONLY_ALIAS_KEYS) {
    if (key in raw) {
      const val = raw[key];
      if (val === undefined || val === null) continue;
      if (typeof val !== "boolean") {
        invalidReadonlyVal = val;
        hasInvalid = true;
        break;
      }
      if (val) hasTrue = true;
      else hasExplicitFalse = true;
    }
  }

  const dropReadonly = !hasInvalid && !hasTrue && !hasExplicitFalse && raw["readonly"] === null;
  const result = copyWithoutAliases(
    raw,
    dropReadonly ? READONLY_ALL_STRIP_SET : READONLY_STRIP_SET,
  );

  if (result["code"] === undefined) {
    const codeAlias =
      raw["script"] ??
      raw["query"] ??
      raw["sql"] ??
      raw["javascript"] ??
      raw["js"] ??
      raw["command"] ??
      raw["execute"] ??
      raw["eval"];
    if (codeAlias !== undefined) result["code"] = codeAlias;
  }

  if (hasInvalid) result["readonly"] = invalidReadonlyVal;
  else if (hasTrue) result["readonly"] = true;
  else if (hasExplicitFalse) result["readonly"] = false;

  return result;
}

export function preprocessTableParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };

  if (result["table"] === undefined) {
    const tableAlias =
      result["tableName"] ??
      result["name"] ??
      result["tbl"] ??
      result["table_name"];
    if (tableAlias !== undefined) result["table"] = tableAlias;
  }

  if (
    typeof result["table"] === "string" &&
    result["table"].length <= MAX_PREPROCESS_STRING_BYTES &&
    (result["table"].startsWith("{") || result["table"].startsWith("["))
  ) {
    try {
      const parsed = safePreprocessJsonParse(result["table"]);
      if (typeof parsed === "object" && parsed !== null) {
        result["table"] = parsed;
      }
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }

  if (typeof result["table"] === "object" && result["table"] !== null) {
    const nested = toRecord(result["table"]);
    result["table"] = nested["name"] ?? nested["tableName"] ?? nested["table"] ?? result["table"];
  }

  if (result["ifExists"] !== undefined) {
    result["ifExists"] = coerceBooleanFlag(result["ifExists"]);
  }
  if (result["ifNotExists"] !== undefined) {
    result["ifNotExists"] = coerceBooleanFlag(result["ifNotExists"]);
  }

  return result;
}

export function preprocessCheckVersionParams(input: unknown): unknown {
  const result = toRecord(preprocessTableParams(input));
  if (typeof result !== "object" || result === null) return result;
  if (result["rowId"] === undefined && result["id"] !== undefined) {
    result["rowId"] = result["id"];
  }
  return result;
}

export function preprocessQueryOnlyParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const v = { ...toRecord(val) };
  const resolved = v["query"] ?? v["sql"];
  if (resolved !== undefined) v["query"] = resolved;
  return v;
}

export function preprocessEventParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const result = { ...toRecord(input) };
  if (result["name"] === undefined && result["eventName"] !== undefined) {
    result["name"] = result["eventName"];
  }
  return result;
}

const BINLOG_EVENT_ALIAS_SET: ReadonlySet<string> = new Set([
  "file",
  "filename",
  "fileName",
  "binlog",
  "log_file",
  "name",
  "pos",
  "start",
]);

export function preprocessBinlogEventsParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const raw = toRecord(input);
  const result = copyWithoutAliases(raw, BINLOG_EVENT_ALIAS_SET);
  if (result["logFile"] === undefined) {
    const logFileAlias =
      raw["file"] ??
      raw["filename"] ??
      raw["fileName"] ??
      raw["binlog"] ??
      raw["log_file"] ??
      raw["name"];
    if (logFileAlias !== undefined) result["logFile"] = logFileAlias;
  }
  if (result["position"] === undefined) {
    const posAlias = raw["pos"] ?? raw["start"];
    if (posAlias !== undefined) result["position"] = posAlias;
  }
  return result;
}

export function preprocessCreateTableParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };
  if (result["name"] === undefined) {
    const nameAlias = result["table"] ?? result["tableName"];
    if (nameAlias !== undefined) result["name"] = nameAlias;
  }
  if (result["columns"] !== undefined && !Array.isArray(result["columns"])) {
    if (typeof result["columns"] === "string") {
      try {
        const parsed = safePreprocessJsonParse(result["columns"]);
        result["columns"] = Array.isArray(parsed)
          ? parsed
          : [{ name: result["columns"], type: "VARCHAR(255)" }];
      } catch {
        result["columns"] = [{ name: result["columns"], type: "VARCHAR(255)" }];
      }
    } else if (typeof result["columns"] === "object" && result["columns"] !== null) {
      result["columns"] = [result["columns"]];
    }
  }
  if (result["ifNotExists"] !== undefined) {
    result["ifNotExists"] = coerceBooleanFlag(result["ifNotExists"]);
  }
  return result;
}

export function preprocessIndexParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };
  if (result["table"] === undefined) {
    const tableAlias = result["tableName"] ?? result["tbl"] ?? result["table_name"];
    if (tableAlias !== undefined) result["table"] = tableAlias;
  }
  if (typeof result["table"] === "object" && result["table"] !== null) {
    const nested = toRecord(result["table"]);
    result["table"] = nested["name"] ?? nested["tableName"] ?? nested["table"] ?? result["table"];
  }
  if (result["name"] === undefined) {
    const nameAlias = result["indexName"] ?? result["index_name"];
    if (nameAlias !== undefined) result["name"] = nameAlias;
  }
  if (typeof result["name"] === "object" && result["name"] !== null) {
    const nested = toRecord(result["name"]);
    result["name"] = nested["name"] ?? nested["indexName"] ?? result["name"];
  }
  if (result["type"] === undefined && result["indexType"] !== undefined) {
    result["type"] = result["indexType"];
  }
  if (typeof result["type"] === "string") result["type"] = result["type"].toUpperCase();
  if (typeof result["indexType"] === "string") result["indexType"] = result["indexType"].toUpperCase();
  if (result["columns"] === undefined && result["column"] !== undefined) {
    result["columns"] = result["column"];
  }
  if (typeof result["columns"] === "object" && result["columns"] !== null && !Array.isArray(result["columns"])) {
    const obj = toRecord(result["columns"]);
    result["columns"] = [obj["name"] ?? obj["column"] ?? obj["columnName"] ?? obj["field"] ?? obj];
  }
  if (typeof result["columns"] === "string") {
    result["columns"] = safePreprocessCsvSplit(result["columns"]);
  } else if (Array.isArray(result["columns"])) {
    if (result["columns"].length === 1 && typeof result["columns"][0] === "string" && result["columns"][0].includes(",")) {
      result["columns"] = safePreprocessCsvSplit(result["columns"][0]);
    } else {
      result["columns"] = result["columns"].map((c: unknown) => {
        if (typeof c === "object" && c !== null) {
          const obj = toRecord(c);
          return obj["name"] ?? obj["column"] ?? obj["columnName"] ?? obj["field"] ?? c;
        }
        return c;
      });
    }
  }
  if (result["unique"] !== undefined) result["unique"] = coerceBooleanFlag(result["unique"]);
  if (result["ifNotExists"] !== undefined) result["ifNotExists"] = coerceBooleanFlag(result["ifNotExists"]);
  return result;
}
