/**
 * Vector, spatial, and statistics parameter preprocessors.
 */

import { preprocessTableParams, safePreprocessJsonParse } from "./core.js";
import { toRecord } from "../../../../utils/type-guards.js";

function parseJsonArrayOrDropAlias(
  raw: unknown,
  hadExplicitKey: boolean,
): { keep: true; value: unknown } | { keep: false } {
  if (typeof raw !== "string") {
    return { keep: true, value: raw };
  }
  try {
    const parsed = safePreprocessJsonParse(raw);
    if (Array.isArray(parsed)) return { keep: true, value: parsed };
  } catch {
    // Not a JSON array string
  }
  return hadExplicitKey ? { keep: true, value: raw } : { keep: false };
}

function normalizeVectorItem(item: unknown): unknown {
  if (typeof item !== "object" || item === null) return item;
  const orig = toRecord(item);
  const itemObj = { ...orig };
  const resolvedId = orig["id"] ?? orig["rowId"] ?? orig["recordId"];
  const rawVec =
    orig["vector"] ?? orig["queryVector"] ?? orig["query"] ?? orig["sql"] ?? orig["search"];
  for (const alias of ["rowId", "recordId", "queryVector", "query", "sql", "search"]) {
    Reflect.deleteProperty(itemObj, alias);
  }
  if (resolvedId !== undefined) itemObj["id"] = resolvedId;

  if (rawVec !== undefined) {
    const vecRes = parseJsonArrayOrDropAlias(rawVec, orig["vector"] !== undefined);
    if (vecRes.keep) itemObj["vector"] = vecRes.value;
    else Reflect.deleteProperty(itemObj, "vector");
  } else {
    Reflect.deleteProperty(itemObj, "vector");
  }
  return itemObj;
}

function parseStrictInt(raw: string): number {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
}

function parseStrictFloat(raw: string): number {
  const trimmed = raw.trim();
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(trimmed)) return Number.NaN;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function coerceNumericField(
  result: Record<string, unknown>,
  key: string,
  parser: (s: string) => number,
): void {
  const val = result[key];
  if (typeof val === "string") {
    const parsed = parser(val);
    if (!Number.isNaN(parsed)) result[key] = parsed;
  }
}

export function preprocessVectorParams(input: unknown): unknown {
  const result = toRecord(preprocessTableParams(input));
  if (typeof result !== "object" || result === null) return result;

  const orig = typeof input === "object" && input !== null ? toRecord(input) : {};
  result["queryVector"] ??=
    result["vector"] ?? result["query"] ?? result["sql"] ?? result["search"];
  result["vector"] ??= result["queryVector"];
  result["id"] ??= result["rowId"] ?? result["recordId"];
  result["idColumn"] ??= result["idCol"] ?? result["primaryKey"];
  result["column"] ??= result["vectorColumn"] ?? result["col"];
  result["vectorColumn"] ??= result["column"];

  const rawQueryVector = result["queryVector"];
  const rawVector = result["vector"];
  const qvRes = parseJsonArrayOrDropAlias(rawQueryVector, orig["queryVector"] !== undefined);
  if (qvRes.keep) result["queryVector"] = qvRes.value;
  else delete result["queryVector"];

  const vRes =
    rawVector === rawQueryVector
      ? Array.isArray(qvRes.keep ? qvRes.value : undefined) || orig["vector"] !== undefined
        ? { keep: true as const, value: qvRes.keep ? qvRes.value : rawVector }
        : { keep: false as const }
      : parseJsonArrayOrDropAlias(rawVector, orig["vector"] !== undefined);
  if (vRes.keep) result["vector"] = vRes.value;
  else delete result["vector"];

  result["maxDistance"] ??= result["distance"] ?? result["radius"];
  const textCandidate = result["query"] ?? result["sql"] ?? result["search"];
  if (result["queryText"] === undefined && typeof textCandidate === "string") {
    let isVectorArray = false;
    try {
      isVectorArray = Array.isArray(safePreprocessJsonParse(textCandidate));
    } catch {
      // Not a JSON array string
    }
    if (!isVectorArray) {
      result["queryText"] = textCandidate;
    }
  }
  if (typeof result["metric"] === "string") result["metric"] = result["metric"].toUpperCase();
  result["k"] ??= result["limit"];
  result["limit"] ??= result["k"];

  coerceNumericField(result, "k", parseStrictInt);
  coerceNumericField(result, "limit", parseStrictInt);
  coerceNumericField(result, "rrfK", parseStrictInt);
  coerceNumericField(result, "maxDistance", parseStrictFloat);
  coerceNumericField(result, "vectorWeight", parseStrictFloat);
  coerceNumericField(result, "textWeight", parseStrictFloat);

  if (Array.isArray(result["items"])) {
    result["items"] = result["items"].map(normalizeVectorItem);
  }
  return result;
}

export function preprocessSpatialParams(input: unknown): unknown {
  const result = toRecord(preprocessTableParams(input));
  if (typeof result !== "object" || result === null) return result;

  if (Array.isArray(input)) {
    if (result["geometry1"] === undefined && input.length > 0) result["geometry1"] = input[0];
    if (result["geometry2"] === undefined && input.length > 1) result["geometry2"] = input[1];
    if (result["srid"] === undefined && input.length > 2) result["srid"] = input[2];
  } else {
    if (result["geometry1"] === undefined && result["0"] !== undefined) result["geometry1"] = result["0"];
    if (result["geometry2"] === undefined && result["1"] !== undefined) result["geometry2"] = result["1"];
  }

  if (result["spatialColumn"] === undefined) {
    let col =
      result["geometryColumn"] ??
      result["column"] ??
      result["columnName"] ??
      result["geomColumn"] ??
      result["col"] ??
      result["columns"];
    if (Array.isArray(col)) col = col[0];
    if (typeof col === "object" && col !== null) {
      const colObj = toRecord(col);
      col = colObj["name"] ?? colObj["column"] ?? col;
    }
    if (col !== undefined) result["spatialColumn"] = col;
  }

  result["type"] ??= result["geometryType"] ?? result["geomType"];

  if (result["polygon"] === undefined) {
    result["polygon"] =
      result["wkt"] ??
      result["geometry"] ??
      result["value"] ??
      (result["point"] !== undefined
        ? Array.isArray(result["point"])
          ? JSON.stringify(result["point"])
          : result["point"]
        : undefined);
  }

  if (result["geometry"] === undefined) {
    result["geometry"] =
      result["wkt"] ??
      result["polygon"] ??
      (result["point"] !== undefined
        ? Array.isArray(result["point"])
          ? JSON.stringify(result["point"])
          : result["point"]
        : undefined);
  }

  result["geometry1"] ??= result["geomColumn1"];
  result["geometry2"] ??= result["geomColumn2"];
  return result;
}

export function preprocessStatsParams(input: unknown): unknown {
  const result = toRecord(preprocessTableParams(input));
  if (typeof result !== "object" || result === null) return result;

  result["column"] ??= result["columnName"] ?? result["col"] ?? result["fieldName"];
  result["timeColumn"] ??= result["time"] ?? result["dateColumn"] ?? result["timestamp"];
  result["valueColumn"] ??= result["val"] ?? result["value"] ?? result["valColumn"];
  result["xColumn"] ??= result["columnX"] ?? result["colX"] ?? result["x"];
  result["yColumn"] ??= result["columnY"] ?? result["colY"] ?? result["y"];
  return result;
}
