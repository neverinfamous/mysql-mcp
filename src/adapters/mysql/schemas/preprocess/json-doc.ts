/**
 * JSON column and Docstore parameter preprocessors.
 */

import {
  escapeIdentifier as escapeIdentifierImported,
  escapeSqlStringLiteral,
} from "../../../../utils/validators.js";
import {
  coerceBooleanFlag,
  copyWithoutAliases as copyWithoutAliasesImported,
  ensureJsonPath as ensureJsonPathImported,
  MAX_PREPROCESS_STRING_BYTES,
  safePreprocessCsvSplit,
  safePreprocessJsonParse,
  setOwnProp,
} from "./core.js";
import {
  isRecord as isRecordImported,
  toRecord as toRecordImported,
  toOptionalString as toOptionalStringImported,
} from "../../../../utils/type-guards.js";

const localEscapeIdentifier = escapeIdentifierImported;
const localCopyWithoutAliases = copyWithoutAliasesImported;
const localIsRecord = isRecordImported;
const localEnsureJsonPath = ensureJsonPathImported;
const localToRecord = toRecordImported;
const localToOptionalString = toOptionalStringImported;

const EMPTY_FILTER_STRINGS: ReadonlySet<string> = new Set(["{}", "[]", '""', ""]);
const DOC_NUM_KEYS = ["limit", "offset"] as const;

const COLUMN_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const JSON_PATH_ALIAS_SET: ReadonlySet<string> = new Set([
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
]);
const DOC_COLLECTION_ALIAS_SET: ReadonlySet<string> = new Set([
  "collectionName",
  "table",
  "tableName",
  "tbl",
  "database",
  "document",
  "data",
  "items",
]);
const DOC_FILTER_ALIAS_KEYS = [
  "criteria",
  "condition",
  "query",
  "sql",
  "where",
  "search",
] as const;
const DOC_FILTER_COMBINED_STRIP_SET: ReadonlySet<string> = new Set([
  "collectionName",
  "table",
  "tableName",
  "tbl",
  "database",
  "document",
  "data",
  "items",
  "criteria",
  "condition",
  "update",
  "query",
  "sql",
  "where",
  "documentId",
  "search",
  "patch",
]);
const DOC_INDEX_STRIP_SET: ReadonlySet<string> = new Set([
  "collectionName",
  "table",
  "tableName",
  "tbl",
  "database",
  "indexName",
  "index",
]);

function escapeSqlString(raw: string): string {
  return `'${escapeSqlStringLiteral(raw)}'`;
}

function tryJsonStringify(val: unknown): string | undefined {
  try {
    return JSON.stringify(val);
  } catch {
    return undefined;
  }
}

function formatFilterPredicate(column: string, rawVal: unknown): string | null {
  if (!COLUMN_IDENTIFIER_RE.test(column)) {
    return null;
  }
  const safeCol = `\`${localEscapeIdentifier(column)}\``;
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
  return `${safeCol} = ${escapeSqlString(tryJsonStringify(rawVal) ?? "")}`;
}

function resolveWhereParam(v: Record<string, unknown>): unknown {
  let where = v["where"] ?? v["filter"] ?? v["condition"] ?? v["query"] ?? v["sql"];
  if (where !== undefined && typeof where === "object" && where !== null && !Array.isArray(where)) {
    const obj = localToRecord(where);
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
  if (allowObject && typeof val === "object") return tryJsonStringify(val) ?? val;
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
  const v = localToRecord(val);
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
      ? rawPaths.map((p) => localEnsureJsonPath(localToOptionalString(coerceString(p)) ?? ""))
      : localEnsureJsonPath(localToOptionalString(coerceString(rawPaths)) ?? "");
  }

  const stripIdCol =
    (v["rowId"] !== undefined || v["id"] !== undefined) &&
    Object.hasOwn(v, "idColumn");
  const result = localCopyWithoutAliases(v, JSON_PATH_ALIAS_SET);
  if (stripIdCol) {
    const cleanResult: Record<string, unknown> = {};
    for (const k in result) {
      if (Object.hasOwn(result, k) && k !== "idColumn") {
        setOwnProp(cleanResult, k, result[k]);
      }
    }
    return applyJsonColumnFields(cleanResult, rawTable, rawColumn, rawPath, finalPaths, where, rawSearchValue);
  }

  return applyJsonColumnFields(result, rawTable, rawColumn, rawPath, finalPaths, where, rawSearchValue);
}

function applyJsonColumnFields(
  result: Record<string, unknown>,
  rawTable: unknown,
  rawColumn: unknown,
  rawPath: unknown,
  finalPaths: unknown,
  where: unknown,
  rawSearchValue: unknown,
): Record<string, unknown> {

  const tableVal = coerceString(rawTable);
  const columnVal = coerceString(rawColumn);
  const pathVal = localEnsureJsonPath(localToOptionalString(coerceString(rawPath)));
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

export function preprocessDocCollectionParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const v = localToRecord(input);
  const result = localCopyWithoutAliases(v, DOC_COLLECTION_ALIAS_SET);
  const resolvedName =
    v["name"] ??
    v["collection"] ??
    v["collectionName"] ??
    v["table"] ??
    v["tableName"] ??
    v["tbl"];
  if (resolvedName !== undefined) {
    result["name"] = resolvedName;
  }
  if (v["collection"] === undefined && result["name"] !== undefined) {
    result["collection"] = result["name"];
  }
  if (result["schema"] === undefined && v["database"] !== undefined) {
    result["schema"] = v["database"];
  }
  if (result["documents"] === undefined) {
    const rawDoc = v["document"] ?? v["data"] ?? v["items"];
    if (rawDoc !== undefined) {
      result["documents"] = Array.isArray(rawDoc) ? rawDoc : [rawDoc];
    }
  }
  if (result["documents"] !== undefined) {
    result["documents"] = normalizeCollectionDocs(result["documents"]);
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
      return localIsRecord(val) ? (tryJsonStringify(val) ?? val) : val;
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
  const v = localToRecord(val);
  const result = localCopyWithoutAliases(v, DOC_FILTER_COMBINED_STRIP_SET);

  const resolvedName =
    v["name"] ??
    v["collection"] ??
    v["collectionName"] ??
    v["table"] ??
    v["tableName"] ??
    v["tbl"];
  if (resolvedName !== undefined) {
    result["name"] = resolvedName;
  }
  if (v["collection"] === undefined && result["name"] !== undefined) {
    result["collection"] = result["name"];
  }
  if (result["schema"] === undefined && v["database"] !== undefined) {
    result["schema"] = v["database"];
  }
  if (result["documents"] === undefined) {
    const rawDoc = v["document"] ?? v["data"] ?? v["items"];
    if (rawDoc !== undefined) {
      result["documents"] = Array.isArray(rawDoc) ? rawDoc : [rawDoc];
    }
  }
  if (result["documents"] !== undefined) {
    result["documents"] = normalizeCollectionDocs(result["documents"]);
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

  const filterAlias = extractFilterAlias(v);
  const setAlias = v["patch"] ?? v["update"];
  if (result["filter"] === undefined && filterAlias !== undefined) {
    result["filter"] = filterAlias;
  }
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
    if (localIsRecord(result["filter"])) {
      result["filter"] = tryJsonStringify(result["filter"]) ?? result["filter"];
    }
    if (typeof result["filter"] === "string" && EMPTY_FILTER_STRINGS.has(result["filter"])) {
      const cleanResult: Record<string, unknown> = {};
      for (const k in result) {
        if (Object.hasOwn(result, k) && k !== "filter") {
          setOwnProp(cleanResult, k, result[k]);
        }
      }
      return finalizeDocFilterTail(cleanResult);
    }
  }
  return finalizeDocFilterTail(result);
}

function finalizeDocFilterTail(result: Record<string, unknown>): Record<string, unknown> {
  if (typeof result["arrayAppend"] === "string") {
    try {
      result["arrayAppend"] = safePreprocessJsonParse(result["arrayAppend"]);
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }
  for (const numKey of DOC_NUM_KEYS) {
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

  return result;
}

export function preprocessDocIndexParams(val: unknown): unknown {
  if (val == null || typeof val !== "object") return val ?? {};
  const v = localToRecord(val);
  const result = localCopyWithoutAliases(v, DOC_INDEX_STRIP_SET);

  result["collection"] ??=
    v["collectionName"] ?? v["table"] ?? v["tableName"] ?? v["tbl"];
  if (result["schema"] === undefined && v["database"] !== undefined) {
    result["schema"] = v["database"];
  }
  result["name"] ??= v["indexName"] ?? v["index"];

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
      if (typeof f === "string") return { path: localEnsureJsonPath(f) };
      if (typeof f !== "object" || f === null) return f;
      const fRec = localToRecord(f);
      const fieldObj: Record<string, unknown> = {};
      for (const fk in fRec) {
        if (Object.hasOwn(fRec, fk) && fk !== "field") {
          setOwnProp(fieldObj, fk, fRec[fk]);
        }
      }
      if (fieldObj["path"] === undefined && fRec["field"] !== undefined) {
        fieldObj["path"] = fRec["field"];
      }
      if (typeof fieldObj["path"] === "string") {
        fieldObj["path"] = localEnsureJsonPath(fieldObj["path"]);
      }
      if (typeof fieldObj["type"] === "string") {
        const upType = fieldObj["type"].toUpperCase();
        fieldObj["type"] = upType === "INTEGER" ? "INT" : upType;
      }
      return fieldObj;
    });
  }

  return result;
}
