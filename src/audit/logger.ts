/**
 * mysql-mcp — Audit Logger
 *
 * Async-buffered JSONL writer for the audit trail with sanitized payloads,
 * isolated SQLite retry queue, and safe tail reading.
 */

import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditConfig, AuditEntry, AuditCategory } from "./types.js";
import type { SystemDb } from "../observability/system-db.js";
import { sanitizeLogText, sanitizeLogValue } from "../utils/log-sanitizer.js";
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
function toAuditEntry(val: unknown): AuditEntry {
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

/** [BOUNDARY] Narrow an untrusted SQLite row into an AuditEntry. */
function mapRowToAuditEntry(row: unknown): AuditEntry {
  if (!isRecord(row)) throw new Error("Audit row is not an object");
  const scopesJson = getOptionalString(row, "scopesJson");
  const argsJson = getOptionalString(row, "argsJson");
  const parsedScopes: unknown = scopesJson ? JSON.parse(scopesJson) : [];
  const parsedArgs: unknown = argsJson ? JSON.parse(argsJson) : undefined;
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

const BUFFER_HIGH_WATER = 50;
const FLUSH_INTERVAL_MS = 100;
const DEFAULT_RECENT_COUNT = 50;
const STDERR_SENTINEL = "stderr";
const TAIL_READ_BYTES = 65_536;
const MAX_SQLITE_RETRY_LINES = 500;

/** Entry accepted by log(): read-category entries omit user/scopes. */
export type AuditLogInput = Omit<AuditEntry, "user" | "scopes"> & {
  user?: string | null | undefined;
  scopes?: string[] | undefined;
};

function sanitizedArgs(args: Record<string, unknown>): { args?: Record<string, unknown> } {
  const clean: unknown = sanitizeLogValue(args);
  return isRecord(clean) ? { args: clean } : {};
}

function sanitizeAuditEntry(entry: AuditLogInput): AuditLogInput {
  return {
    ...entry,
    ...(entry.user != null ? { user: sanitizeLogText(entry.user) } : {}),
    ...(entry.error !== undefined
      ? { error: sanitizeLogText(entry.error) }
      : {}),
    ...(entry.args !== undefined
      ? sanitizedArgs(entry.args)
      : {}),
  };
}

type SystemDbHandle = ReturnType<SystemDb["getDb"]>;

interface BufferedAuditEntry {
  json: string;
  entry: AuditLogInput;
  scopesJson: string | null;
  argsJson: string | null;
}

const insertTxCache = new WeakMap<
  SystemDbHandle,
  (entries: BufferedAuditEntry[]) => void
>();

function getInsertTx(db: SystemDbHandle): (entries: BufferedAuditEntry[]) => void {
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

export class AuditLogger {
  readonly config: AuditConfig;

  private buffer: BufferedAuditEntry[] = [];
  private sqliteRetryQueue: BufferedAuditEntry[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;
  private dirEnsured = false;
  private readonly stderrMode: boolean;
  private systemDb: SystemDb | null = null;

  constructor(config: AuditConfig) {
    this.config = config;
    this.stderrMode = config.logPath.trim().toLowerCase() === STDERR_SENTINEL;

    if (config.enabled) {
      this.flushTimer = setInterval(() => {
        void this.flush();
      }, FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  /**
   * Append an audit entry to the buffer after redaction and sanitization.
   */
  log(entry: AuditLogInput): void {
    if (this.closed || !this.config.enabled) return;

    try {
      const cleanEntry = sanitizeAuditEntry(entry);
      const scopesJson =
        cleanEntry.scopes !== undefined ? JSON.stringify(cleanEntry.scopes) : null;
      let argsJson: string | null = null;
      let json: string;
      try {
        argsJson = cleanEntry.args ? JSON.stringify(cleanEntry.args) : null;
        json = JSON.stringify(cleanEntry);
      } catch {
        const fallbackArgs = { error: "Unserializable args" };
        argsJson = JSON.stringify(fallbackArgs);
        json = JSON.stringify({
          ...cleanEntry,
          args: fallbackArgs,
        });
      }
      this.buffer.push({ json, entry: cleanEntry, scopesJson, argsJson });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] Entry sanitization failed: ${message}\n`);
      return;
    }

    if (this.buffer.length >= BUFFER_HIGH_WATER) {
      void this.flush();
    }
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
  }

  private flushToSystemDb(entries: BufferedAuditEntry[]): void {
    if (!this.systemDb) return;
    const batch =
      this.sqliteRetryQueue.length > 0
        ? [...this.sqliteRetryQueue, ...entries]
        : entries;
    if (batch.length === 0) return;

    try {
      const db = this.systemDb.getDb();
      const transaction = getInsertTx(db);
      transaction(batch);
      this.sqliteRetryQueue = [];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] SystemDb write failed: ${message}\n`);
      this.sqliteRetryQueue = batch.slice(-MAX_SQLITE_RETRY_LINES);
    }
  }

  private async waitForActiveFlush(): Promise<void> {
    if (!this.activeFlush) return;
    await this.activeFlush;
    return this.waitForActiveFlush();
  }

  async flush(): Promise<void> {
    if (this.activeFlush !== null) {
      await this.waitForActiveFlush();
    }

    if (this.buffer.length === 0 && this.sqliteRetryQueue.length === 0) {
      return;
    }

    const doFlush = async (): Promise<void> => {
      const items = this.buffer;
      this.buffer = [];

      const MAX_BUFFER_RETRY = 10_000;

      if (items.length > 0) {
        await this.rotateIfNeeded();
        try {
          const payload = items.map((item) => item.json).join("\n") + "\n";
          if (this.stderrMode) {
            process.stderr.write(payload);
          } else {
            await this.ensureDirectory();
            await appendFile(this.config.logPath, payload, "utf-8");
          }
          this.flushToSystemDb(items);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[AUDIT] Write failed: ${message}\n`);
          const combined = [...items, ...this.buffer];
          this.buffer =
            combined.length > MAX_BUFFER_RETRY
              ? combined.slice(-MAX_BUFFER_RETRY)
              : combined;
        }
      } else if (this.sqliteRetryQueue.length > 0) {
        this.flushToSystemDb([]);
      }
    };

    this.activeFlush = doFlush();
    try {
      await this.activeFlush;
    } finally {
      this.activeFlush = null;
    }
  }

  async close(): Promise<void> {
    this.closed = true;

    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }

    await this.flush();
  }

  async recent(count: number = DEFAULT_RECENT_COUNT): Promise<AuditEntry[]> {
    if (this.stderrMode) return [];

    await this.flush();

    if (this.systemDb) {
      try {
        const db = this.systemDb.getDb();
        const rows: unknown[] = db
          .prepare(
            `SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT ?`,
          )
          .all(count);
        return rows.map((row) => mapRowToAuditEntry(row));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[AUDIT] SystemDb recent read failed: ${message}\n`);
      }
    }

    try {
      let fh: Awaited<ReturnType<typeof open>>;
      try {
        fh = await open(this.config.logPath, "r");
      } catch {
        return [];
      }

      try {
        const info = await fh.stat();
        const fileSize = info.size;
        if (fileSize === 0) return [];

        const readSize = Math.min(fileSize, TAIL_READ_BYTES);
        const startOffset = fileSize - readSize;

        const buf = Buffer.alloc(readSize);
        await fh.read(buf, 0, readSize, startOffset);
        const chunk = buf.toString("utf-8");

        const rawLines = chunk.split("\n").filter(Boolean);
        const lines = startOffset > 0 ? rawLines.slice(1) : rawLines;
        const tail = lines.slice(-count);

        return tail.reduce<AuditEntry[]>((acc, line) => {
          try {
            acc.push(toAuditEntry(JSON.parse(line)));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            process.stderr.write(`[AUDIT] Skipping malformed log line: ${msg}\n`);
          }
          return acc;
        }, []);
      } finally {
        await fh.close();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] Tail read failed: ${msg}\n`);
      return [];
    }
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(dirname(this.config.logPath), { recursive: true });
    this.dirEnsured = true;
  }

  private async rotateIfNeeded(): Promise<void> {
    if (this.stderrMode || !this.config.maxSizeBytes) return;
    try {
      const info = await stat(this.config.logPath).catch(() => null);
      if (!info || info.size < this.config.maxSizeBytes) return;

      await [4, 3, 2, 1].reduce(
        (chain, i) =>
          chain.then(async () => {
            const oldFile = `${this.config.logPath}.${String(i)}`;
            const newFile = `${this.config.logPath}.${String(i + 1)}`;
            await rename(oldFile, newFile).catch(() => null);
          }),
        Promise.resolve(),
      );

      const rotatedPath = `${this.config.logPath}.1`;
      await rename(this.config.logPath, rotatedPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] Log rotation failed: ${msg}\n`);
    }
  }

  async search(filters: {
    tool?: string | undefined;
    category?: string | undefined;
    success?: boolean | undefined;
    requestId?: string | undefined;
    fromTimestamp?: string | undefined;
    toTimestamp?: string | undefined;
    search?: string | undefined;
    limit?: number | undefined;
    offset?: number | undefined;
  }): Promise<{ entries: AuditEntry[]; totalCount: number }> {
    if (this.stderrMode || !this.systemDb) {
      return { entries: [], totalCount: 0 };
    }

    await this.flush();

    try {
      const db = this.systemDb.getDb();
      let sql = "SELECT * FROM audit_logs WHERE 1=1";
      let countSql = "SELECT COUNT(*) as c FROM audit_logs WHERE 1=1";
      const params: unknown[] = [];

      if (filters.tool) {
        sql += " AND tool = ?";
        countSql += " AND tool = ?";
        params.push(filters.tool);
      }
      if (filters.category) {
        sql += " AND category = ?";
        countSql += " AND category = ?";
        params.push(filters.category);
      }
      if (filters.success !== undefined) {
        sql += " AND success = ?";
        countSql += " AND success = ?";
        params.push(filters.success ? 1 : 0);
      }
      if (filters.requestId) {
        sql += " AND requestId = ?";
        countSql += " AND requestId = ?";
        params.push(filters.requestId);
      }
      if (filters.fromTimestamp) {
        sql += " AND timestamp >= ?";
        countSql += " AND timestamp >= ?";
        params.push(filters.fromTimestamp);
      }
      if (filters.toTimestamp) {
        sql += " AND timestamp <= ?";
        countSql += " AND timestamp <= ?";
        params.push(filters.toTimestamp);
      }
      if (filters.search) {
        sql += " AND (error LIKE ? OR argsJson LIKE ? OR tool LIKE ?)";
        countSql += " AND (error LIKE ? OR argsJson LIKE ? OR tool LIKE ?)";
        const searchTerm = `%${filters.search}%`;
        params.push(searchTerm, searchTerm, searchTerm);
      }

      const countRow: unknown = db.prepare(countSql).get(...params);
      const totalCount = isRecord(countRow) ? getNumber(countRow, "c") : 0;

      sql += " ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?";
      params.push(filters.limit ?? 50);
      params.push(filters.offset ?? 0);

      const rows: unknown[] = db.prepare(sql).all(...params);
      return { entries: rows.map((row) => mapRowToAuditEntry(row)), totalCount };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] SystemDb search failed: ${msg}\n`);
      throw new Error(`Audit log search failed: ${msg}`, { cause: err });
    }
  }
}
