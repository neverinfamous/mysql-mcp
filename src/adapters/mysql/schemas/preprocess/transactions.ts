/**
 * Transaction and query parameter preprocessors.
 */
import { toRecord as toRecordImported } from "../../../../utils/type-guards.js";
import {
  copyWithoutAliases as copyWithoutAliasesImported,
  safePreprocessJsonParse,
} from "./core.js";

const localCopyWithoutAliases = copyWithoutAliasesImported;
const localToRecord = toRecordImported;

const QUERY_STRIP_SET: ReadonlySet<string> = new Set(["transaction_id"]);
const TX_ALIAS_KEYS = ["transactionId", "txId", "tx", "transaction_id"] as const;
const TX_ID_STRIP_SET: ReadonlySet<string> = new Set([
  "transactionId",
  "txId",
  "tx",
  "transaction_id",
]);
const SAVEPOINT_ALIAS_KEYS = [
  "savepoint",
  "name",
  "savepointName",
  "id",
  "savepoint_name",
] as const;
const SAVEPOINT_STRIP_SET: ReadonlySet<string> = new Set([
  "transactionId",
  "txId",
  "tx",
  "transaction_id",
  "savepoint",
  "name",
  "savepointName",
  "id",
  "savepoint_name",
]);
const ISO_ALIAS_KEYS = ["isolationLevel", "isolation_level", "level"] as const;
const ISO_STRIP_SET: ReadonlySet<string> = new Set([
  "isolationLevel",
  "isolation_level",
  "level",
]);
const TX_EXEC_STRIP_SET: ReadonlySet<string> = new Set([
  "isolationLevel",
  "queries",
  "sqls",
]);

function coerceTxField(raw: unknown, aliasKeys: readonly string[]): unknown {
  if (raw === undefined) return undefined;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = localToRecord(raw);
    for (const k of aliasKeys) {
      if (obj[k] !== undefined) {
        return obj[k];
      }
    }
    return raw;
  }
  return raw;
}

export function preprocessQueryParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const v = localToRecord(input);
  const result = localCopyWithoutAliases(v, QUERY_STRIP_SET);
  if (result["query"] === undefined && v["sql"] !== undefined) {
    result["query"] = v["sql"];
  }
  if (result["transactionId"] === undefined) {
    const txAlias = v["txId"] ?? v["tx"] ?? v["transaction_id"];
    if (txAlias !== undefined) result["transactionId"] = txAlias;
  }
  if (result["params"] === undefined) {
    const pAlias = v["parameters"] ?? v["values"];
    if (pAlias !== undefined) result["params"] = pAlias;
  }
  if (result["params"] !== undefined && !Array.isArray(result["params"])) {
    result["params"] = [result["params"]];
  }
  return result;
}

export function preprocessTransactionIdParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {};
  }
  const v = localToRecord(input);
  const rawTx = v["transactionId"] ?? v["txId"] ?? v["tx"] ?? v["transaction_id"];
  const normalized = localCopyWithoutAliases(v, TX_ID_STRIP_SET);
  const coercedTx = coerceTxField(rawTx, TX_ALIAS_KEYS);
  if (coercedTx !== undefined) normalized["transactionId"] = coercedTx;
  return normalized;
}

export function preprocessSavepointParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const v = localToRecord(input);
  const rawTx = v["transactionId"] ?? v["txId"] ?? v["tx"] ?? v["transaction_id"];
  const rawSp =
    v["savepoint"] ??
    v["name"] ??
    v["savepointName"] ??
    v["id"] ??
    v["savepoint_name"];
  const result = localCopyWithoutAliases(v, SAVEPOINT_STRIP_SET);
  const coercedTx = coerceTxField(rawTx, TX_ALIAS_KEYS);
  if (coercedTx !== undefined) result["transactionId"] = coercedTx;
  const coercedSp = coerceTxField(rawSp, SAVEPOINT_ALIAS_KEYS);
  if (coercedSp !== undefined) result["savepoint"] = coercedSp;
  return result;
}

export function preprocessTransactionBeginParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const v = localToRecord(input);
  const rawIso = v["isolationLevel"] ?? v["isolation_level"] ?? v["level"];
  const result = localCopyWithoutAliases(v, ISO_STRIP_SET);
  const coerced = coerceTxField(rawIso, ISO_ALIAS_KEYS);
  const normalizedIso = typeof coerced === "string" ? coerced.toUpperCase() : coerced;
  if (normalizedIso !== undefined) result["isolationLevel"] = normalizedIso;
  return result;
}

function normalizeStatementEntry(s: unknown): unknown {
  if (typeof s !== "object" || s === null) return s;
  const obj = localToRecord(s);
  let params = obj["params"] ?? obj["parameters"] ?? obj["values"];
  if (typeof params === "string" && params.trim().startsWith("[")) {
    try {
      const parsed = safePreprocessJsonParse(params);
      if (Array.isArray(parsed)) params = Array.from<unknown>(parsed);
    } catch {
      // Keep raw string for downstream Zod validation
    }
  }
  const paramsArray = params !== undefined ? (Array.isArray(params) ? params : [params]) : undefined;
  const sql = typeof obj["sql"] === "string" ? obj["sql"] : typeof obj["query"] === "string" ? obj["query"] : null;
  if (sql === null) return s;
  return paramsArray !== undefined ? { sql, params: paramsArray } : sql;
}

export function preprocessTransactionExecuteParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const v = localToRecord(input);
  const result = localCopyWithoutAliases(v, TX_EXEC_STRIP_SET);

  const rawIso = v["isolationLevel"] ?? v["isolation_level"] ?? v["level"];
  const coercedIso = coerceTxField(rawIso, ISO_ALIAS_KEYS);
  const normalizedIso = typeof coercedIso === "string" ? coercedIso.toUpperCase() : coercedIso;
  if (normalizedIso !== undefined) result["isolationLevel"] = normalizedIso;

  const rawStmts =
    v["statements"] ?? v["queries"] ?? v["sqls"] ?? v["query"] ?? v["sql"];
  if (rawStmts !== undefined) result["statements"] = rawStmts;

  if (typeof result["statements"] === "string") {
    if (result["statements"].trim().startsWith("[")) {
      try {
        const parsed = safePreprocessJsonParse(result["statements"]);
        result["statements"] = Array.isArray(parsed)
          ? Array.from<unknown>(parsed)
          : [result["statements"]];
      } catch {
        result["statements"] = [result["statements"]];
      }
    } else {
      result["statements"] = [result["statements"]];
    }
  } else if (result["statements"] !== undefined && !Array.isArray(result["statements"])) {
    result["statements"] = [result["statements"]];
  }

  if (Array.isArray(result["statements"])) {
    result["statements"] = result["statements"].map(normalizeStatementEntry);
  }

  return result;
}
