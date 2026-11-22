/**
 * Core table, database, index, and query parameter preprocessors.
 */

import { ValidationError } from "../../../../types/modules/errors.js";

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

export function ensureJsonPath(p: string | undefined): string | undefined;
export function ensureJsonPath(p: string): string;
export function ensureJsonPath(p: string | undefined): string | undefined {
  if (!p) return p;

  let formatted = p;
  if (!formatted.startsWith("$")) {
    formatted = formatted.startsWith("[") ? "$" + formatted : "$." + formatted;
  }

  if (
    /\[[^\d*"']+\]/.test(formatted) ||
    /\.\d/.test(formatted) ||
    formatted.trim().endsWith("**")
  ) {
    throw new ValidationError(`Invalid JSON path syntax: ${p}`);
  }

  return formatted;
}

export function preprocessDatabaseParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };
  if (result["database"] === undefined) {
    if (result["db"] !== undefined) result["database"] = result["db"];
    else if (result["schema"] !== undefined) result["database"] = result["schema"];
  }
  return result;
}

export function preprocessExecuteCodeParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input ?? {};
  }
  const raw = input as Record<string, unknown>;
  const result: Record<string, unknown> = { ...raw };
  if (result["code"] === undefined) {
    result["code"] =
      result["script"] ??
      result["query"] ??
      result["sql"] ??
      result["javascript"] ??
      result["js"] ??
      result["command"] ??
      result["execute"] ??
      result["eval"];
  }

  let hasTrue = false;
  let hasExplicitFalse = false;
  let invalidReadonlyVal: unknown;
  let hasInvalid = false;

  for (const key of ["readonly", "readOnly", "read_only"] as const) {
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

  delete result["readOnly"];
  delete result["read_only"];

  if (hasInvalid) result["readonly"] = invalidReadonlyVal;
  else if (hasTrue) result["readonly"] = true;
  else if (hasExplicitFalse) result["readonly"] = false;
  else if (result["readonly"] === null) delete result["readonly"];

  return result;
}

export function preprocessTableParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };

  if (result["table"] === undefined) {
    result["table"] =
      result["tableName"] ??
      result["name"] ??
      result["tbl"] ??
      result["table_name"];
  }

  if (
    typeof result["table"] === "string" &&
    (result["table"].startsWith("{") || result["table"].startsWith("["))
  ) {
    try {
      const parsed = JSON.parse(result["table"]) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        result["table"] = parsed;
      }
    } catch {
      // Ignore
    }
  }

  if (typeof result["table"] === "object" && result["table"] !== null) {
    const nested = result["table"] as Record<string, unknown>;
    result["table"] = nested["name"] ?? nested["tableName"] ?? nested["table"] ?? result["table"];
  }

  if (typeof result["ifExists"] === "string") {
    result["ifExists"] = result["ifExists"].toLowerCase() === "true";
  }
  if (typeof result["ifNotExists"] === "string") {
    result["ifNotExists"] = result["ifNotExists"].toLowerCase() === "true";
  }

  return result;
}

export function preprocessCheckVersionParams(input: unknown): unknown {
  const result = preprocessTableParams(input) as Record<string, unknown>;
  if (typeof result !== "object" || result === null) return result;
  if (result["rowId"] === undefined && result["id"] !== undefined) {
    result["rowId"] = result["id"];
  }
  return result;
}

export function preprocessQueryOnlyParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const v = val as Record<string, unknown>;
  return {
    ...v,
    query: v["query"] ?? v["sql"],
  };
}

export function preprocessEventParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const result = { ...(input as Record<string, unknown>) };
  if (result["name"] === undefined && result["eventName"] !== undefined) {
    result["name"] = result["eventName"];
  }
  return result;
}

export function preprocessBinlogEventsParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const result = { ...(input as Record<string, unknown>) };
  if (result["logFile"] === undefined) {
    result["logFile"] =
      result["file"] ??
      result["filename"] ??
      result["fileName"] ??
      result["binlog"] ??
      result["log_file"] ??
      result["name"];
  }
  if (result["position"] === undefined) {
    result["position"] = result["pos"] ?? result["start"];
  }
  for (const alias of ["file", "filename", "fileName", "binlog", "log_file", "name", "pos", "start"]) {
    Reflect.deleteProperty(result, alias);
  }
  return result;
}

export function preprocessCreateTableParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };
  if (result["name"] === undefined) {
    result["name"] = result["table"] ?? result["tableName"];
  }
  if (result["columns"] !== undefined && !Array.isArray(result["columns"])) {
    if (typeof result["columns"] === "string") {
      try {
        const parsed = JSON.parse(result["columns"]) as unknown;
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
  if (typeof result["ifNotExists"] === "string") {
    result["ifNotExists"] = result["ifNotExists"].toLowerCase() === "true";
  }
  return result;
}

export function preprocessIndexParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };
  result["table"] ??= result["tableName"] ?? result["tbl"] ?? result["table_name"];
  if (typeof result["table"] === "object" && result["table"] !== null) {
    const nested = result["table"] as Record<string, unknown>;
    result["table"] = nested["name"] ?? nested["tableName"] ?? nested["table"] ?? result["table"];
  }
  result["name"] ??= result["indexName"] ?? result["index_name"];
  if (typeof result["name"] === "object" && result["name"] !== null) {
    const nested = result["name"] as Record<string, unknown>;
    result["name"] = nested["name"] ?? nested["indexName"] ?? result["name"];
  }
  result["type"] ??= result["indexType"];
  if (typeof result["type"] === "string") result["type"] = result["type"].toUpperCase();
  if (typeof result["indexType"] === "string") result["indexType"] = result["indexType"].toUpperCase();
  result["columns"] ??= result["column"];
  if (typeof result["columns"] === "object" && result["columns"] !== null && !Array.isArray(result["columns"])) {
    const obj = result["columns"] as Record<string, unknown>;
    result["columns"] = [obj["name"] ?? obj["column"] ?? obj["columnName"] ?? obj["field"] ?? JSON.stringify(obj)];
  }
  if (typeof result["columns"] === "string") {
    result["columns"] = result["columns"].includes(",")
      ? result["columns"].split(",").map((c) => c.trim())
      : [result["columns"]];
  } else if (Array.isArray(result["columns"])) {
    if (result["columns"].length === 1 && typeof result["columns"][0] === "string" && result["columns"][0].includes(",")) {
      result["columns"] = result["columns"][0].split(",").map((c) => c.trim());
    } else {
      result["columns"] = result["columns"].map((c: unknown) => {
        if (typeof c === "object" && c !== null) {
          const obj = c as Record<string, unknown>;
          return obj["name"] ?? obj["column"] ?? obj["columnName"] ?? obj["field"] ?? JSON.stringify(c);
        }
        return c;
      });
    }
  }
  if (typeof result["unique"] === "string") result["unique"] = result["unique"].toLowerCase() === "true";
  if (typeof result["ifNotExists"] === "string") result["ifNotExists"] = result["ifNotExists"].toLowerCase() === "true";
  return result;
}
