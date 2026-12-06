import type { Transaction } from "better-sqlite3";
import type { SystemDb } from "../observability/system-db.js";
import type { AuditCategory } from "./types.js";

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
