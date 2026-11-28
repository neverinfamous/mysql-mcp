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

interface AuditLogRow {
  timestamp: string;
  requestId: string;
  tool: string;
  category: string;
  scope: string;
  user: string | null;
  scopesJson: string | null;
  durationMs: number;
  success: number;
  tokenEstimate: number | null;
  completionTokens: number | null;
  error: string | null;
  argsJson: string | null;
  backupPath: string | null;
}

const BUFFER_HIGH_WATER = 50;
const FLUSH_INTERVAL_MS = 100;
const DEFAULT_RECENT_COUNT = 50;
const STDERR_SENTINEL = "stderr";
const TAIL_READ_BYTES = 65_536;
const MAX_SQLITE_RETRY_LINES = 500;

function sanitizeAuditEntry(entry: AuditEntry): AuditEntry {
  return {
    ...entry,
    ...(entry.user != null ? { user: sanitizeLogText(entry.user) } : {}),
    ...(entry.error !== undefined
      ? { error: sanitizeLogText(entry.error) }
      : {}),
    ...(entry.args !== undefined
      ? { args: sanitizeLogValue(entry.args) as Record<string, unknown> }
      : {}),
  };
}

function mapRowToAuditEntry(row: AuditLogRow): AuditEntry {
  return {
    timestamp: row.timestamp,
    requestId: row.requestId,
    tool: row.tool,
    category: row.category as AuditCategory,
    scope: row.scope,
    user: row.user,
    scopes: row.scopesJson ? (JSON.parse(row.scopesJson) as string[]) : [],
    durationMs: row.durationMs,
    success: row.success === 1,
    tokenEstimate: row.tokenEstimate ?? undefined,
    completionTokens: row.completionTokens ?? undefined,
    error: row.error ?? undefined,
    args: row.argsJson
      ? (JSON.parse(row.argsJson) as Record<string, unknown>)
      : undefined,
    backup: row.backupPath ?? undefined,
  };
}

export class AuditLogger {
  readonly config: AuditConfig;

  private buffer: string[] = [];
  private sqliteRetryQueue: string[] = [];
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private activeFlush: Promise<void> | null = null;
  private closed = false;
  private dirEnsured = false;
  private readonly stderrMode: boolean;
  private systemDb: SystemDb | null = null;

  constructor(config: AuditConfig) {
    this.config = config;
    this.stderrMode = config.logPath.toLowerCase() === STDERR_SENTINEL;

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
  log(entry: AuditEntry): void {
    if (this.closed || !this.config.enabled) return;

    const cleanEntry = sanitizeAuditEntry(entry);
    try {
      this.buffer.push(JSON.stringify(cleanEntry));
    } catch {
      this.buffer.push(
        JSON.stringify({
          ...cleanEntry,
          args: { error: "Unserializable args" },
        }),
      );
    }

    if (this.buffer.length >= BUFFER_HIGH_WATER) {
      void this.flush();
    }
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
  }

  private flushToSystemDb(lines: string[]): void {
    if (!this.systemDb) return;
    const batch = [...this.sqliteRetryQueue, ...lines];
    if (batch.length === 0) return;

    try {
      const db = this.systemDb.getDb();
      const stmt = db.prepare(`
        INSERT INTO audit_logs (timestamp, requestId, tool, category, scope, user, scopesJson, durationMs, success, tokenEstimate, completionTokens, error, argsJson, backupPath)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const transaction = db.transaction((entries: string[]) => {
        for (const line of entries) {
          const log = JSON.parse(line) as AuditEntry;
          stmt.run(
            log.timestamp,
            log.requestId,
            log.tool,
            log.category,
            log.scope,
            log.user ?? null,
            log.scopes !== undefined ? JSON.stringify(log.scopes) : null,
            log.durationMs,
            log.success ? 1 : 0,
            log.tokenEstimate ?? null,
            log.completionTokens ?? null,
            log.error ?? null,
            log.args ? JSON.stringify(log.args) : null,
            log.backup ?? null,
          );
        }
      });

      transaction(batch);
      this.sqliteRetryQueue = [];
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] SystemDb write failed: ${message}\n`);
      this.sqliteRetryQueue = batch.slice(-MAX_SQLITE_RETRY_LINES);
    }
  }

  async flush(): Promise<void> {
    if (this.activeFlush) {
      await this.activeFlush;
      if (this.buffer.length === 0 && this.sqliteRetryQueue.length === 0) {
        return;
      }
    }

    if (this.buffer.length === 0 && this.sqliteRetryQueue.length === 0) {
      return;
    }

    const doFlush = async (): Promise<void> => {
      await this.rotateIfNeeded();
      const lines = this.buffer;
      this.buffer = [];

      if (lines.length > 0) {
        try {
          if (this.stderrMode) {
            process.stderr.write(lines.join("\n") + "\n");
          } else {
            await this.ensureDirectory();
            await appendFile(
              this.config.logPath,
              lines.join("\n") + "\n",
              "utf-8",
            );
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          process.stderr.write(`[AUDIT] Write failed: ${message}\n`);
          this.buffer.unshift(...lines);
          return;
        }
      }

      this.flushToSystemDb(lines);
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
        const rows = db
          .prepare(
            `SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT ?`,
          )
          .all(count) as AuditLogRow[];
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
            acc.push(JSON.parse(line) as AuditEntry);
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
    try {
      await mkdir(dirname(this.config.logPath), { recursive: true });
      this.dirEnsured = true;
    } catch {
      this.dirEnsured = true;
    }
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

      const totalCount = (db.prepare(countSql).get(...params) as { c: number })
        .c;

      sql += " ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?";
      params.push(filters.limit ?? 50);
      params.push(filters.offset ?? 0);

      const rows = db.prepare(sql).all(...params) as AuditLogRow[];
      return { entries: rows.map((row) => mapRowToAuditEntry(row)), totalCount };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[AUDIT] SystemDb search failed: ${msg}\n`);
      return { entries: [], totalCount: 0 };
    }
  }
}
