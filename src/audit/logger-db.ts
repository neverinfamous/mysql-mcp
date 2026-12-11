import type { Statement, Transaction } from "better-sqlite3";
import type { SystemDb } from "../observability/system-db.js";
import type { AuditCategory, AuditEntry } from "./types.js";
import {
  getNumber,
  getOptionalString,
  getString,
  isOneOf,
  isRecord,
  isStringArray,
} from "../utils/type-guards.js";

const AUDIT_CATEGORIES: readonly AuditCategory[] = [
  "read",
  "write",
  "admin",
  "auth",
  "error",
  "resource",
];

function optionalNumber(rec: Record<string, unknown>, key: string): number | undefined {
  return typeof rec[key] === "number" ? getNumber(rec, key) : undefined;
}

/** [BOUNDARY] Narrow an untrusted JSON value into an AuditEntry. */
export function toAuditEntry(val: unknown): AuditEntry {
  if (!isRecord(val)) throw new Error("Audit entry is not an object");
  const category = val["category"];
  const user = val["user"];
  const args = val["args"];
  const status = val["status"];
  const scopes = val["scopes"];
  return {
    timestamp: getString(val, "timestamp"),
    requestId: getString(val, "requestId"),
    tool: getString(val, "tool"),
    category: isOneOf(category, AUDIT_CATEGORIES) ? category : "read",
    scope: getString(val, "scope"),
    user: typeof user === "string" ? user : null,
    scopes: isStringArray(scopes) ? scopes : [],
    durationMs: getNumber(val, "durationMs"),
    success: val["success"] === true,
    ...(status === "error" || status === "info" ? { status } : {}),
    error: getOptionalString(val, "error"),
    args: isRecord(args) ? args : undefined,
    backup: getOptionalString(val, "backup"),
    tokenEstimate: optionalNumber(val, "tokenEstimate"),
    completionTokens: optionalNumber(val, "completionTokens"),
  };
}

function safeParseJson(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** [BOUNDARY] Narrow an untrusted SQLite row into an AuditEntry. */
export function mapRowToAuditEntry(row: unknown): AuditEntry {
  if (!isRecord(row)) throw new Error("Audit row is not an object");
  const scopesJson = getOptionalString(row, "scopesJson");
  const argsJson = getOptionalString(row, "argsJson");
  const parsedScopes: unknown = safeParseJson(scopesJson) ?? [];
  const parsedArgs: unknown = safeParseJson(argsJson);
  const category = row["category"];
  const user = row["user"];
  return {
    timestamp: getString(row, "timestamp"),
    requestId: getString(row, "requestId"),
    tool: getString(row, "tool"),
    category: isOneOf(category, AUDIT_CATEGORIES) ? category : "read",
    scope: getString(row, "scope"),
    user: typeof user === "string" ? user : null,
    scopes: isStringArray(parsedScopes) ? parsedScopes : [],
    durationMs: getNumber(row, "durationMs"),
    success: row["success"] === 1,
    tokenEstimate: optionalNumber(row, "tokenEstimate"),
    completionTokens: optionalNumber(row, "completionTokens"),
    error: getOptionalString(row, "error"),
    args: isRecord(parsedArgs) ? parsedArgs : undefined,
    backup: getOptionalString(row, "backupPath"),
  };
}

const searchStmtCache = new WeakMap<SystemDbHandle, Map<string, Statement>>();

export function getCachedAuditSearchStmt(db: SystemDbHandle, sql: string): Statement {
  let bySql = searchStmtCache.get(db);
  if (!bySql) {
    bySql = new Map<string, Statement>();
    searchStmtCache.set(db, bySql);
  }
  let stmt = bySql.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    bySql.set(sql, stmt);
  }
  return stmt;
}

export type SystemDbHandle = ReturnType<SystemDb["getDb"]>;

export interface AuditInsertRow {
  timestamp: string;
  requestId: string;
  tool: string;
  category: AuditCategory;
  scope: string;
  user?: string | null | undefined;
  durationMs: number;
  success: boolean;
  status?: AuditEntry["status"] | undefined;
  tokenEstimate?: number | undefined;
  completionTokens?: number | undefined;
  error?: string | undefined;
  backup?: string | undefined;
}

export interface BufferedAuditEntry {
  json: string;
  entry: AuditInsertRow;
  scopesJson: string | null;
  argsJson: string | null;
}

const insertTxCache = new WeakMap<
  SystemDbHandle,
  Transaction<(entries: BufferedAuditEntry[]) => void>
>();

export function getInsertTx(
  db: SystemDbHandle,
): Transaction<(entries: BufferedAuditEntry[]) => void> {
  let cached = insertTxCache.get(db);
  if (cached) return cached;
  const stmt = db.prepare(`
    INSERT INTO audit_logs (timestamp, requestId, tool, category, scope, user, scopesJson, durationMs, success, tokenEstimate, completionTokens, error, argsJson, backupPath)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  cached = db.transaction((entries: BufferedAuditEntry[]) => {
    for (const item of entries) {
      const log = item.entry;
      stmt.run(
        log.timestamp,
        log.requestId,
        log.tool,
        log.category,
        log.scope,
        log.user ?? null,
        item.scopesJson,
        log.durationMs,
        log.success ? 1 : 0,
        log.tokenEstimate ?? null,
        log.completionTokens ?? null,
        log.error ?? null,
        item.argsJson,
        log.backup ?? null,
      );
    }
  });
  insertTxCache.set(db, cached);
  return cached;
}

const recentStmtCache = new WeakMap<
  SystemDbHandle,
  ReturnType<SystemDbHandle["prepare"]>
>();

export function getRecentStmt(
  db: SystemDbHandle,
): ReturnType<SystemDbHandle["prepare"]> {
  let cached = recentStmtCache.get(db);
  if (!cached) {
    cached = db.prepare(
      `SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT ?`,
    );
    recentStmtCache.set(db, cached);
  }
  return cached;
}
