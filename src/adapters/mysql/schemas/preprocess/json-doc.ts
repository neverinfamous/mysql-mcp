/**
 * JSON column and Docstore parameter preprocessors.
 */

import { escapeIdentifier, escapeSqlStringLiteral } from "../../../../utils/validators.js";
import {
  coerceBooleanFlag,
  ensureJsonPath,
  MAX_PREPROCESS_STRING_BYTES,
  safePreprocessCsvSplit,
  safePreprocessJsonParse,
} from "./core.js";
import { isRecord, toRecord, toOptionalString } from "../../../../utils/type-guards.js";

const COLUMN_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const JSON_PATH_ALIASES = [
  "tableName",
  "name",
  "tbl",
  "table_name",
  "col",
  "columnName",
  "valueColumn",
  "fieldName",
  "c",
  "json_path",
  "jsonPath",
  "key",
  "keys",
  "rowId",
  "id",
  "filter",
  "condition",
  "query",
  "sql",
  "searchString",
  "searchStr",
  "search",
  "text",
  "keyword",
] as const;
const DOC_COLLECTION_ALIASES = [
  "collectionName",
  "table",
  "tableName",
  "tbl",
  "database",
  "document",
  "data",
  "items",
] as const;
const DOC_FILTER_ALIAS_KEYS = [
  "criteria",
  "condition",
  "query",
  "sql",
  "where",
  "search",
] as const;

function escapeSqlString(raw: string): string {
  return `'${escapeSqlStringLiteral(raw)}'`;
}

function formatFilterPredicate(column: string, rawVal: unknown): string | null {
  if (!COLUMN_IDENTIFIER_RE.test(column)) {
    return null;
  }
  const safeCol = `\`${escapeIdentifier(column)}\``;
  if (rawVal === null) {
    return `${safeCol} IS NULL`;
  }
  if (typeof rawVal === "string") {
    return `${safeCol} = ${escapeSqlString(rawVal)}`;
  }
  if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
    return `${safeCol} = ${String(rawVal)}`;
  }
  if (typeof rawVal === "boolean") {
    return `${safeCol} = ${String(rawVal)}`;
  }
  return `${safeCol} = ${escapeSqlString(JSON.stringify(rawVal) ?? "")}`;
}

function resolveWhereParam(v: Record<string, unknown>): unknown {
  let where = v["where"] ?? v["filter"] ?? v["condition"] ?? v["query"] ?? v["sql"];
  if (where !== undefined && typeof where === "object" && where !== null && !Array.isArray(where)) {
    const obj = toRecord(where);
    const conditions: string[] = [];
    for (const k of Object.keys(obj)) {
      const pred = formatFilterPredicate(k, obj[k]);
      if (pred === null) {
        return { invalidWhereColumn: k };
      }
      conditions.push(pred);
    }
    if (conditions.length > 0) {
      where = conditions.join(" AND ");
    }
  }

  if (where === undefined && (v["rowId"] !== undefined || v["id"] !== undefined)) {
    const rawIdCol = v["idColumn"];
    const idCol = typeof rawIdCol === "string" && rawIdCol !== "" ? rawIdCol : "id";
    const rowId = v["rowId"] ?? v["id"];
    const pred = formatFilterPredicate(idCol, rowId);
    where = pred ?? { invalidIdColumn: idCol };
  }
  return where;
}

function coerceString(val: unknown, isWhere = false, allowObject = false): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "string") return val;
  if (allowObject && typeof val === "object") return JSON.stringify(val);
  if (isWhere && (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint")) {
    return val;
  }
  if (!allowObject) return val;
  if (typeof val === "number" || typeof val === "boolean" || typeof val === "bigint") {
    return val.toString();
  }
  return val;
}

export function preprocessJsonColumnParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const v = toRecord(val);
  const where = resolveWhereParam(v);

  const rawTable = v["table"] ?? v["tableName"] ?? v["name"] ?? v["tbl"] ?? v["table_name"];
  const rawColumn = v["column"] ?? v["col"] ?? v["columnName"] ?? v["valueColumn"] ?? v["fieldName"] ?? v["c"];
  const rawPath = v["path"] ?? v["json_path"] ?? v["jsonPath"] ?? v["key"] ?? (Array.isArray(v["keys"]) ? undefined : v["keys"]);
  const rawSearchValue =
    v["searchValue"] ??
    v["searchString"] ??
    v["searchStr"] ??
    v["search"] ??
    v["text"] ??
    v["keyword"];

  const rawPaths = v["paths"] ?? (Array.isArray(v["keys"]) ? v["keys"] : undefined);
  let finalPaths: unknown = rawPaths;
  if (rawPaths !== undefined) {
    finalPaths = Array.isArray(rawPaths)
      ? rawPaths.map((p) => ensureJsonPath(toOptionalString(coerceString(p)) ?? ""))
      : ensureJsonPath(toOptionalString(coerceString(rawPaths)) ?? "");
  }

  const result: Record<string, unknown> = { ...v };
  for (const alias of JSON_PATH_ALIASES) {
    if (alias in result) Reflect.deleteProperty(result, alias);
  }
  if ((v["rowId"] !== undefined || v["id"] !== undefined) && "idColumn" in result) {
    Reflect.deleteProperty(result, "idColumn");
  }

  const tableVal = coerceString(rawTable);
  const columnVal = coerceString(rawColumn);
  const pathVal = ensureJsonPath(toOptionalString(coerceString(rawPath)));
  const whereVal = coerceString(where, true, false);
  const searchVal = coerceString(rawSearchValue, false, false);

  if (tableVal !== undefined) result["table"] = tableVal;
  if (columnVal !== undefined) result["column"] = columnVal;
  if (pathVal !== undefined) result["path"] = pathVal;
  if (finalPaths !== undefined) result["paths"] = finalPaths;
  if (whereVal !== undefined) result["where"] = whereVal;
  if (searchVal !== undefined) result["searchValue"] = searchVal;

  return result;
}

function normalizeCollectionDocs(docs: unknown): unknown {
  if (typeof docs === "string") {
    try {
      const parsed = safePreprocessJsonParse(docs);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return docs;
    }
  }
  if (!Array.isArray(docs)) return docs;
  return docs.map((d: unknown) => {
    if (typeof d === "string") {
      try {
        return safePreprocessJsonParse(d);
      } catch {
        return d;
      }
    }
    return d;
  });
}

function coerceDocStringField(val: unknown): unknown {
  if (val === undefined || typeof val === "string") return val;
  return val;
}

export function preprocessDocCollectionParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };
  const resolvedName =
    result["name"] ??
    result["collection"] ??
    result["collectionName"] ??
    result["table"] ??
    result["tableName"] ??
    result["tbl"];
  if (resolvedName !== undefined) {
    result["name"] = resolvedName;
  }
  if (result["collection"] === undefined && result["name"] !== undefined) {
    result["collection"] = result["name"];
  }
  if (result["schema"] === undefined && result["database"] !== undefined) {
    result["schema"] = result["database"];
  }
  if (result["documents"] === undefined) {
    const rawDoc = result["document"] ?? result["data"] ?? result["items"];
    if (rawDoc !== undefined) {
      result["documents"] = Array.isArray(rawDoc) ? rawDoc : [rawDoc];
    }
  }
  if (result["documents"] !== undefined) {
    result["documents"] = normalizeCollectionDocs(result["documents"]);
  }
  if (result["name"] !== undefined) {
    result["name"] = coerceDocStringField(result["name"]);
  }
  if (result["collection"] !== undefined) {
    result["collection"] = coerceDocStringField(result["collection"]);
  }
  if (typeof result["schema"] === "number" || typeof result["schema"] === "boolean") {
    result["schema"] = String(result["schema"]);
  }
  if (result["ifNotExists"] !== undefined) {
    result["ifNotExists"] = coerceBooleanFlag(result["ifNotExists"]);
  }
  if (result["ifExists"] !== undefined) {
    result["ifExists"] = coerceBooleanFlag(result["ifExists"]);
  }
  for (const k of DOC_COLLECTION_ALIASES) {
    if (k in result) Reflect.deleteProperty(result, k);
  }
  return result;
}

function extractFilterAlias(result: Record<string, unknown>): unknown {
  if (result["documentId"] !== undefined) {
    const docId = result["documentId"];
    if (typeof docId === "string") return docId;
    if (typeof docId === "number" || typeof docId === "boolean") return String(docId);
    return docId;
  }
  for (const key of DOC_FILTER_ALIAS_KEYS) {
    const val = result[key];
    if (val !== undefined) {
      return isRecord(val) ? JSON.stringify(val) : val;
    }
  }
  return undefined;
}

function parseJsonOrCsvList(raw: string): unknown[] {
  if (raw.length > MAX_PREPROCESS_STRING_BYTES) {
    return [raw];
  }
  try {
    const parsed = safePreprocessJsonParse(raw);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return safePreprocessCsvSplit(raw);
  }
}

export function preprocessDocFilterParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  // preprocessDocCollectionParams already creates a fresh record shallow copy for object inputs
  const result = toRecord(preprocessDocCollectionParams(val));

  if (result["schema"] === undefined && result["database"] !== undefined) {
    result["schema"] = result["database"];
  }
  const filterAlias = extractFilterAlias(result);
  if (result["filter"] === undefined && filterAlias !== undefined) {
    result["filter"] = filterAlias;
  }
  const setAlias = result["patch"] ?? result["update"];
  if (result["set"] === undefined && setAlias !== undefined) {
    result["set"] = setAlias;
  }

  if (typeof result["set"] === "string") {
    try {
      const parsed = safePreprocessJsonParse(result["set"]);
      if (typeof parsed === "object" && parsed !== null) result["set"] = parsed;
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }
  if (typeof result["unset"] === "string") {
    result["unset"] = parseJsonOrCsvList(result["unset"]);
  } else if (result["unset"] !== undefined && !Array.isArray(result["unset"])) {
    result["unset"] = [result["unset"]];
  }

  if (result["filter"] !== undefined) {
    if (isRecord(result["filter"])) {
      result["filter"] = JSON.stringify(result["filter"]);
    }
    if (typeof result["filter"] === "string" && ["{}", "[]", '""', ""].includes(result["filter"])) {
      Reflect.deleteProperty(result, "filter");
    }
  }
  if (typeof result["arrayAppend"] === "string") {
    try {
      result["arrayAppend"] = safePreprocessJsonParse(result["arrayAppend"]);
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }
  for (const numKey of ["limit", "offset"] as const) {
    const raw = result[numKey];
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (/^-?\d+$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isSafeInteger(parsed)) result[numKey] = parsed;
      }
    }
  }
  if (typeof result["fields"] === "string") {
    result["fields"] = parseJsonOrCsvList(result["fields"]);
  } else if (result["fields"] !== undefined && !Array.isArray(result["fields"])) {
    result["fields"] = [result["fields"]];
  }

  for (const k of ["criteria", "condition", "update", "query", "sql", "where", "documentId", "search", "patch"]) {
    Reflect.deleteProperty(result, k);
  }
  return result;
}

export function preprocessDocIndexParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const result = { ...toRecord(val) };

  result["collection"] ??=
    result["collectionName"] ?? result["table"] ?? result["tableName"] ?? result["tbl"];
  if (result["schema"] === undefined && result["database"] !== undefined) {
    result["schema"] = result["database"];
  }
  result["name"] ??= result["indexName"] ?? result["index"];

  if (typeof result["fields"] === "string") {
    try {
      const parsed = safePreprocessJsonParse(result["fields"]);
      result["fields"] = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      result["fields"] = [{ path: result["fields"] }];
    }
  } else if (typeof result["fields"] === "object" && result["fields"] !== null && !Array.isArray(result["fields"])) {
    result["fields"] = [result["fields"]];
  }

  if (Array.isArray(result["fields"])) {
    result["fields"] = result["fields"].map((f: unknown) => {
      if (typeof f === "string") return { path: ensureJsonPath(f) };
      if (typeof f !== "object" || f === null) return f;
      const fieldObj = { ...toRecord(f) };
      if (fieldObj["path"] === undefined && fieldObj["field"] !== undefined) {
        fieldObj["path"] = fieldObj["field"];
        delete fieldObj["field"];
      }
      if (typeof fieldObj["path"] === "string") {
        fieldObj["path"] = ensureJsonPath(fieldObj["path"]);
      }
      if (typeof fieldObj["type"] === "string") {
        const upType = fieldObj["type"].toUpperCase();
        fieldObj["type"] = upType === "INTEGER" ? "INT" : upType;
      }
      return fieldObj;
    });
  }

  for (const k of ["collectionName", "table", "tableName", "tbl", "database", "indexName", "index"]) {
    Reflect.deleteProperty(result, k);
  }
  return result;
}
