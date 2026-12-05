import { toRecord } from "../../../../utils/type-guards.js";
/**
 * Transaction and query parameter preprocessors.
 */

function coerceTxField(raw: unknown, aliasKeys: readonly string[]): unknown {
  if (raw === undefined) return undefined;
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = toRecord(raw);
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
  const result = { ...toRecord(input) };
  if (result["query"] === undefined && result["sql"] !== undefined) {
    result["query"] = result["sql"];
  }
  if (result["transactionId"] === undefined) {
    const txAlias = result["txId"] ?? result["tx"] ?? result["transaction_id"];
    if (txAlias !== undefined) result["transactionId"] = txAlias;
  }
  if (result["params"] === undefined) {
    const pAlias = result["parameters"] ?? result["values"];
    if (pAlias !== undefined) result["params"] = pAlias;
  }
  if (result["params"] !== undefined && !Array.isArray(result["params"])) {
    result["params"] = [result["params"]];
  }
  return result;
}

export function preprocessTransactionIdParams(input: unknown): unknown {
  const normalized: Record<string, unknown> =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? { ...toRecord(input) }
      : {};
  const rawTx =
    normalized["transactionId"] ?? normalized["txId"] ?? normalized["tx"] ?? normalized["transaction_id"];

  const coercedTx = coerceTxField(rawTx, [
    "transactionId",
    "txId",
    "tx",
    "transaction_id",
  ]);
  if (coercedTx !== undefined) normalized["transactionId"] = coercedTx;
  else Reflect.deleteProperty(normalized, "transactionId");

  delete normalized["txId"];
  delete normalized["tx"];
  delete normalized["transaction_id"];
  return normalized;
}

export function preprocessSavepointParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };
  const rawTx = result["transactionId"] ?? result["txId"] ?? result["tx"] ?? result["transaction_id"];
  const rawSp =
    result["savepoint"] ??
    result["name"] ??
    result["savepointName"] ??
    result["id"] ??
    result["savepoint_name"];

  const coercedTx = coerceTxField(rawTx, [
    "transactionId",
    "txId",
    "tx",
    "transaction_id",
  ]);
  if (coercedTx !== undefined) result["transactionId"] = coercedTx;
  else Reflect.deleteProperty(result, "transactionId");

  const coercedSp = coerceTxField(rawSp, [
    "savepoint",
    "name",
    "savepointName",
    "id",
    "savepoint_name",
  ]);
  if (coercedSp !== undefined) result["savepoint"] = coercedSp;
  else Reflect.deleteProperty(result, "savepoint");

  for (const k of ["txId", "tx", "transaction_id", "name", "savepointName", "id", "savepoint_name"]) {
    Reflect.deleteProperty(result, k);
  }
  return result;
}

export function preprocessTransactionBeginParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const result = { ...toRecord(input) };
  const rawIso = result["isolationLevel"] ?? result["isolation_level"] ?? result["level"];

  const coerced = coerceTxField(rawIso, [
    "isolationLevel",
    "isolation_level",
    "level",
  ]);
  const normalizedIso = typeof coerced === "string" ? coerced.toUpperCase() : coerced;
  if (normalizedIso !== undefined) result["isolationLevel"] = normalizedIso;
  else Reflect.deleteProperty(result, "isolationLevel");

  delete result["isolation_level"];
  delete result["level"];
  return result;
}

function normalizeStatementEntry(s: unknown): unknown {
  if (typeof s !== "object" || s === null) return s;
  const obj = toRecord(s);
  let params = obj["params"] ?? obj["parameters"] ?? obj["values"];
  if (typeof params === "string" && params.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(params);
      if (Array.isArray(parsed)) params = Array.from<unknown>(parsed);
    } catch {
      // Ignore
    }
  }
  const paramsArray = params !== undefined ? (Array.isArray(params) ? params : [params]) : undefined;
  const sql = typeof obj["sql"] === "string" ? obj["sql"] : typeof obj["query"] === "string" ? obj["query"] : null;
  if (sql === null) return s;
  return paramsArray !== undefined ? { sql, params: paramsArray } : sql;
}

export function preprocessTransactionExecuteParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...toRecord(input) };

  const rawIso = result["isolationLevel"] ?? result["isolation_level"] ?? result["level"];
  const coercedIso = coerceTxField(rawIso, [
    "isolationLevel",
    "isolation_level",
    "level",
  ]);
  const normalizedIso = typeof coercedIso === "string" ? coercedIso.toUpperCase() : coercedIso;
  if (normalizedIso !== undefined) result["isolationLevel"] = normalizedIso;
  else Reflect.deleteProperty(result, "isolationLevel");

  const rawStmts =
    result["statements"] ?? result["queries"] ?? result["sqls"] ?? result["query"] ?? result["sql"];
  if (rawStmts !== undefined) result["statements"] = rawStmts;

  if (typeof result["statements"] === "string") {
    if (result["statements"].trim().startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(result["statements"]);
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

  delete result["queries"];
  delete result["sqls"];
  return result;
}
