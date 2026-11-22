/**
 * Transaction and query parameter preprocessors.
 */

function coerceTxField(raw: unknown, aliasKeys: readonly string[]): unknown {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return String(raw);
  if (Array.isArray(raw)) return String(raw[0] ?? "");
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as Record<string, unknown>;
    let extracted: unknown;
    for (const k of aliasKeys) {
      if (obj[k] !== undefined) {
        extracted = obj[k];
        break;
      }
    }
    const candidate = extracted ?? raw;
    return typeof candidate === "string" ? candidate : (JSON.stringify(candidate) ?? "");
  }
  return raw;
}

export function preprocessQueryParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };
  if (result["query"] === undefined && result["sql"] !== undefined) {
    result["query"] = result["sql"];
  }
  result["transactionId"] ??= result["txId"] ?? result["tx"] ?? result["transaction_id"];
  result["params"] ??= result["parameters"] ?? result["values"];
  if (result["params"] !== undefined && !Array.isArray(result["params"])) {
    result["params"] = [result["params"]];
  }
  return result;
}

export function preprocessTransactionIdParams(input: unknown): unknown {
  const normalized: Record<string, unknown> =
    typeof input === "object" && input !== null && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>) }
      : {};
  normalized["transactionId"] ??=
    normalized["txId"] ?? normalized["tx"] ?? normalized["transaction_id"];

  normalized["transactionId"] = coerceTxField(normalized["transactionId"], [
    "transactionId",
    "txId",
    "tx",
    "transaction_id",
  ]);

  delete normalized["txId"];
  delete normalized["tx"];
  delete normalized["transaction_id"];
  return normalized;
}

export function preprocessSavepointParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const result = { ...(input as Record<string, unknown>) };
  result["transactionId"] ??= result["txId"] ?? result["tx"] ?? result["transaction_id"];
  result["savepoint"] ??=
    result["name"] ?? result["savepointName"] ?? result["id"] ?? result["savepoint_name"];

  result["transactionId"] = coerceTxField(result["transactionId"], [
    "transactionId",
    "txId",
    "tx",
    "transaction_id",
  ]);
  result["savepoint"] = coerceTxField(result["savepoint"], [
    "savepoint",
    "name",
    "savepointName",
    "id",
    "savepoint_name",
  ]);

  for (const k of ["txId", "tx", "transaction_id", "name", "savepointName", "id", "savepoint_name"]) {
    Reflect.deleteProperty(result, k);
  }
  return result;
}

export function preprocessTransactionBeginParams(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input ?? {};
  const result = { ...(input as Record<string, unknown>) };
  result["isolationLevel"] ??= result["isolation_level"] ?? result["level"];

  const coerced = coerceTxField(result["isolationLevel"], [
    "isolationLevel",
    "isolation_level",
    "level",
  ]);
  result["isolationLevel"] = typeof coerced === "string" ? coerced.toUpperCase() : coerced;

  delete result["isolation_level"];
  delete result["level"];
  return result;
}

function normalizeStatementEntry(s: unknown): unknown {
  if (typeof s !== "object" || s === null) return s;
  const obj = s as Record<string, unknown>;
  let params = obj["params"] ?? obj["parameters"] ?? obj["values"];
  if (typeof params === "string" && params.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(params) as unknown;
      if (Array.isArray(parsed)) params = parsed;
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
  const result = { ...(input as Record<string, unknown>) };

  result["isolationLevel"] ??= result["isolation_level"] ?? result["level"];
  const coercedIso = coerceTxField(result["isolationLevel"], [
    "isolationLevel",
    "isolation_level",
    "level",
  ]);
  result["isolationLevel"] = typeof coercedIso === "string" ? coercedIso.toUpperCase() : coercedIso;

  result["statements"] ??= result["queries"] ?? result["sqls"] ?? result["query"] ?? result["sql"];

  if (typeof result["statements"] === "string") {
    if (result["statements"].trim().startsWith("[")) {
      try {
        const parsed = JSON.parse(result["statements"]) as unknown;
        result["statements"] = Array.isArray(parsed) ? parsed : [result["statements"]];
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
