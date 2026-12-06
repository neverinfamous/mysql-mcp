/**
 * mysql-mcp — Audit Logger
 *
 * Async-buffered JSONL writer for the audit trail with sanitized payloads,
 * isolated SQLite retry queue, and safe tail reading.
 */

import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { dirname } from "node:path";
import type { Statement } from "better-sqlite3";
import type { AuditConfig, AuditEntry, AuditCategory } from "./types.js";
import type { SystemDb } from "../observability/system-db.js";
import {
  type AuditInsertRow,
  type BufferedAuditEntry,
  getInsertTx,
  getRecentStmt,
} from "./logger-db.js";
import { sanitizeLogText, sanitizeLogValue } from "../utils/log-sanitizer.js";
import {
  getErrorCode,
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

type AuditDbHandle = ReturnType<SystemDb["getDb"]>;
const auditSearchStmtCache = new WeakMap<AuditDbHandle, Map<string, Statement>>();

function getCachedAuditStmt(db: AuditDbHandle, sql: string): Statement {
  let bySql = auditSearchStmtCache.get(db);
  if (!bySql) {
    bySql = new Map<string, Statement>();
    auditSearchStmtCache.set(db, bySql);
  }
  let stmt = bySql.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    bySql.set(sql, stmt);
  }
  return stmt;
}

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
    ...(entry.error !== undefined ? { error: sanitizeLogText(entry.error) } : {}),
    ...(entry.args !== undefined ? sanitizedArgs(entry.args) : {}),
  };
}

export class AuditLogger {
  readonly config: AuditConfig;

  private buffer: BufferedAuditEntry[] = [];
  private sqliteRetryQueue: BufferedAuditEntry[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;
  private dirEnsured = false;
  private estimatedLogBytes: number | null = null;
  private readonly stderrMode: boolean;
  private systemDb: SystemDb | null = null;

  constructor(config: AuditConfig) {
    this.config = config;
    this.stderrMode = config.logPath.trim().toLowerCase() === STDERR_SENTINEL;
  }

  private scheduleFlush(): void {
    if (!this.config.enabled || this.closed || this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_INTERVAL_MS);
    this.flushTimer.unref();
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
      const cleanArgs = cleanEntry.args;
      let argsJson: string | null = null;
      let baseJson: string;
      let rowEntry: AuditInsertRow;
      if (cleanEntry.scopes !== undefined || cleanArgs !== undefined) {
        const stripped: Record<string, unknown> = {};
        for (const key in cleanEntry) {
          if (
            Object.hasOwn(cleanEntry, key) &&
            key !== "args" &&
            key !== "scopes"
          ) {
            stripped[key] = Reflect.get(cleanEntry, key);
          }
        }
        baseJson = JSON.stringify(stripped);
        rowEntry = {
          timestamp: cleanEntry.timestamp,
          requestId: cleanEntry.requestId,
          tool: cleanEntry.tool,
          category: cleanEntry.category,
          scope: cleanEntry.scope,
          durationMs: cleanEntry.durationMs,
          success: cleanEntry.success,
          ...(cleanEntry.user !== undefined ? { user: cleanEntry.user } : {}),
          ...(cleanEntry.tokenEstimate !== undefined
            ? { tokenEstimate: cleanEntry.tokenEstimate }
            : {}),
          ...(cleanEntry.completionTokens !== undefined
            ? { completionTokens: cleanEntry.completionTokens }
            : {}),
          ...(cleanEntry.error !== undefined ? { error: cleanEntry.error } : {}),
          ...(cleanEntry.backup !== undefined ? { backup: cleanEntry.backup } : {}),
        };
      } else {
        baseJson = JSON.stringify(cleanEntry);
        rowEntry = cleanEntry;
      }
      const extras: string[] = [];
      if (scopesJson !== null) extras.push(`"scopes":${scopesJson}`);
      try {
        argsJson = cleanArgs ? JSON.stringify(cleanArgs) : null;
        if (argsJson !== null) extras.push(`"args":${argsJson}`);
      } catch {
        argsJson = '{"error":"Unserializable args"}';
        extras.push(`"args":${argsJson}`);
      }
      const json =
        extras.length === 0
          ? baseJson
          : `${baseJson.slice(0, -1)},${extras.join(",")}}`;
      this.buffer.push({ json, entry: rowEntry, scopesJson, argsJson });
      if (this.buffer.length >= BUFFER_HIGH_WATER) {
        void this.flush();
      } else {
        this.scheduleFlush();
      }
    } catch (err) {
      const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[AUDIT] Entry sanitization failed: ${message}\n`);
      return;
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
      if (typeof transaction.immediate === "function") {
        transaction.immediate(batch);
      } else {
        transaction(batch);
      }
      this.sqliteRetryQueue = [];
    } catch (err) {
      const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[AUDIT] SystemDb write failed: ${message}\n`);
      this.sqliteRetryQueue = batch.slice(-MAX_SQLITE_RETRY_LINES);
      if (this.sqliteRetryQueue.length > 0) this.scheduleFlush();
    }
  }

  // [INVARIANT]: Serialize concurrent flush()/close()/recent() calls across log rotation and buffer swaps.
  private async waitForActiveFlush(): Promise<void> {
    if (!this.activeFlush) return;
    await this.activeFlush;
    return this.waitForActiveFlush();
  }

  async flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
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
            await appendFile(this.config.logPath, payload, { encoding: "utf-8", mode: 0o600 });
            this.estimatedLogBytes =
              (this.estimatedLogBytes ?? 0) + Buffer.byteLength(payload, "utf-8");
          }
          this.flushToSystemDb(items);
        } catch (err) {
          const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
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
      clearTimeout(this.flushTimer);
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
        const rows: unknown[] = getRecentStmt(db).all(count);
        return rows.map((row) => mapRowToAuditEntry(row));
      } catch (err) {
        const message = sanitizeLogText(err instanceof Error ? err.message : String(err));
        process.stderr.write(`[AUDIT] SystemDb recent read failed: ${message}\n`);
      }
    }

    try {
      const fh = await open(this.config.logPath, "r").catch((err: unknown) => {
        if (getErrorCode(err) === "ENOENT") return null;
        throw err;
      });
      if (fh === null) return [];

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
            const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
            process.stderr.write(`[AUDIT] Skipping malformed log line: ${msg}\n`);
          }
          return acc;
        }, []);
      } finally {
        await fh.close();
      }
    } catch (err) {
      const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[AUDIT] Tail read failed: ${msg}\n`);
      return [];
    }
  }

  private async ensureDirectory(): Promise<void> {
    if (this.dirEnsured) return;
    await mkdir(dirname(this.config.logPath), { recursive: true, mode: 0o700 });
    this.dirEnsured = true;
  }

  private async rotateIfNeeded(): Promise<void> {
    if (this.stderrMode || !this.config.maxSizeBytes) return;
    try {
      if (this.estimatedLogBytes === null) {
        const info = await stat(this.config.logPath).catch(() => null);
        this.estimatedLogBytes = info ? info.size : 0;
      }
      if (this.estimatedLogBytes < this.config.maxSizeBytes) return;
      const info = await stat(this.config.logPath).catch(() => null);
      if (!info || info.size < this.config.maxSizeBytes) {
        this.estimatedLogBytes = info ? info.size : 0;
        return;
      }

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
      this.estimatedLogBytes = 0;
    } catch (err) {
      const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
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
      let whereClause = " WHERE 1=1";
      const params: unknown[] = [];

      if (filters.tool) { whereClause += " AND tool = ?"; params.push(filters.tool); }
      if (filters.category) { whereClause += " AND category = ?"; params.push(filters.category); }
      if (filters.success !== undefined) { whereClause += " AND success = ?"; params.push(filters.success ? 1 : 0); }
      if (filters.requestId) { whereClause += " AND requestId = ?"; params.push(filters.requestId); }
      if (filters.fromTimestamp) { whereClause += " AND timestamp >= ?"; params.push(filters.fromTimestamp); }
      if (filters.toTimestamp) { whereClause += " AND timestamp <= ?"; params.push(filters.toTimestamp); }
      if (filters.search) {
        whereClause += " AND (error LIKE ? OR argsJson LIKE ? OR tool LIKE ?)";
        const searchTerm = `%${filters.search}%`;
        params.push(searchTerm, searchTerm, searchTerm);
      }

      const limit = filters.limit ?? 50;
      const offset = filters.offset ?? 0;
      const sql = `SELECT *, COUNT(*) OVER() AS __total_count FROM audit_logs${whereClause} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?`;
      const rows: unknown[] = getCachedAuditStmt(db, sql).all(...params, limit, offset);

      let totalCount = 0;
      const firstRow = rows[0];
      if (isRecord(firstRow) && typeof firstRow["__total_count"] === "number") {
        totalCount = firstRow["__total_count"];
      } else if (offset > 0) {
        const countSql = `SELECT COUNT(*) as c FROM audit_logs${whereClause}`;
        const countRow: unknown = getCachedAuditStmt(db, countSql).get(...params);
        totalCount = isRecord(countRow) ? getNumber(countRow, "c") : 0;
      }

      return { entries: rows.map((row) => mapRowToAuditEntry(row)), totalCount };
    } catch (err) {
      const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[AUDIT] SystemDb search failed: ${msg}\n`);
      throw new Error(`Audit log search failed: ${msg}`, { cause: err });
    }
  }
}
