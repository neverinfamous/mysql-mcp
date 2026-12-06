/**
 * Admin table maintenance and conditional update parameter preprocessors.
 */

import {
  preprocessTableParams,
  safePreprocessCsvSplit,
  safePreprocessJsonParse,
} from "./core.js";
import { toRecord } from "../../../../utils/type-guards.js";

function normalizeConditionItem(c: unknown): unknown {
  if (typeof c === "object" && c !== null && !Array.isArray(c)) {
    const obj = toRecord(c);
    if (Object.hasOwn(obj, "column") && obj["column"] !== undefined) return obj;
    const keys = Object.keys(obj);
    if (keys.length > 0) {
      return keys.map((k) => ({ column: k, value: obj[k] }));
    }
  }
  return c;
}

export function preprocessConditionalUpdateParams(input: unknown): unknown {
  const result = toRecord(preprocessTableParams(input));
  if (typeof result !== "object" || result === null) return result;

  const conditions = result["conditions"];
  const condition = result["condition"];

  if (result["data"] === undefined && result["updates"] !== undefined) {
    result["data"] = result["updates"];
  }

  let rawConditions: unknown[] = [];
  if (conditions !== undefined) {
    rawConditions = Array.isArray(conditions) ? conditions : [conditions];
  } else if (condition !== undefined) {
    rawConditions = Array.isArray(condition) ? condition : [condition];
  } else if (result["rowId"] !== undefined || result["id"] !== undefined) {
    const val = result["rowId"] ?? result["id"];
    const idCol = result["idColumn"] ?? "id";
    rawConditions = [{ column: idCol, value: val }];
  }

  if (rawConditions.length > 0) {
    result["conditions"] = rawConditions.flatMap(normalizeConditionItem);
  }
  if (result["expectedVersion"] === undefined && result["version"] !== undefined) {
    result["expectedVersion"] = result["version"];
  }
  return result;
}

function unwrapAdminTableValue(raw: unknown): unknown {
  let val = raw;
  if (typeof val === "string" && (val.startsWith("{") || val.startsWith("["))) {
    try {
      const parsed = safePreprocessJsonParse(val);
      if (typeof parsed === "object" && parsed !== null) val = parsed;
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }
  if (typeof val === "object" && val !== null && !Array.isArray(val)) {
    const nested = toRecord(val);
    return (
      nested["name"] ??
      nested["tableName"] ??
      nested["table"] ??
      nested["tables"] ??
      val
    );
  }
  return val;
}

export function preprocessAdminTableParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const v = { ...toRecord(val) };

  for (const key of ["tables", "table", "tableName", "name"] as const) {
    if (v[key] !== undefined) {
      v[key] = unwrapAdminTableValue(v[key]);
    }
  }

  if (typeof v["tables"] === "string") {
    v["tables"] = [v["tables"]];
  }
  if (!Array.isArray(v["tables"])) {
    const fallback = v["table"] ?? v["tableName"] ?? v["name"];
    if (Array.isArray(fallback)) v["tables"] = fallback;
    else if (typeof fallback === "string") v["tables"] = [fallback];
  }

  if (Array.isArray(v["tables"])) {
    v["tables"] = v["tables"].flatMap((t: unknown) => {
      let item = t;
      if (typeof item === "object" && item !== null) {
        const obj = toRecord(item);
        item = obj["name"] ?? obj["tableName"] ?? obj["table"] ?? item;
      }
      if (typeof item === "string" && item.includes(",")) {
        return safePreprocessCsvSplit(item);
      }
      return item;
    });
  }

  delete v["table"];
  delete v["tableName"];
  delete v["name"];
  return v;
}
