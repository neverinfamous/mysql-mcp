/**
 * mysql-mcp — Audit Logger
 *
 * Async-buffered JSONL writer for the audit trail with sanitized payloads,
 * isolated SQLite retry queue, and safe tail reading.
 */

import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditConfig, AuditEntry } from "./types.js";
import type { SystemDb } from "../observability/system-db.js";
import {
  type AuditInsertRow,
  type BufferedAuditEntry,
  getCachedAuditSearchStmt,
  getInsertTx,
  getRecentStmt,
  mapRowToAuditEntry,
  toAuditEntry,
} from "./logger-db.js";
import {
  appendAuditFileNoFollow,
  lstatAuditNoSymlink,
  openAuditReadNoFollow,
  rotateAuditFilesNoFollow,
} from "./logger-io.js";
import { sanitizeLogText, sanitizeLogValue } from "../utils/log-sanitizer.js";
import {
  getNumber,
  isRecord,
} from "../utils/type-guards.js";

const BUFFER_HIGH_WATER = 250;
const FLUSH_INTERVAL_MS = 100;
const DEFAULT_RECENT_COUNT = 50;
const STDERR_SENTINEL = "stderr";
const TAIL_READ_BYTES = 65_536;
const MAX_AUDIT_ARGS_BYTES = 32_768;
const MAX_AUDIT_LINE_BYTES = 49_152; // [INVARIANT]: Must stay < TAIL_READ_BYTES (64 KiB) so recent() tail reads capture >= 1 full line.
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

function boundAuditLineToCap(
  cleanEntry: AuditLogInput,
  baseJson: string,
  scopesJson: string | null,
  lineBytes: number,
): { json: string; argsJson: string | null } {
  const hasArgs = cleanEntry.args !== undefined;
  const truncArgs = hasArgs
    ? JSON.stringify({ _truncated: true, originalBytes: lineBytes })
    : null;
  const boundedExtras: string[] = [];
  if (scopesJson !== null) boundedExtras.push(`"scopes":${scopesJson}`);
  if (truncArgs !== null) boundedExtras.push(`"args":${truncArgs}`);
  let json =
    boundedExtras.length === 0
      ? baseJson
      : `${baseJson.slice(0, -1)},${boundedExtras.join(",")}}`;
  if (Buffer.byteLength(json, "utf-8") <= MAX_AUDIT_LINE_BYTES) {
    return { json, argsJson: truncArgs };
  }
  let boundedError = cleanEntry.error !== undefined ? cleanEntry.error.slice(0, 1024) : undefined;
  let boundedScopes = cleanEntry.scopes !== undefined ? ["..."] : undefined;
  const buildBounded = (): string => {
    const stripped: Record<string, unknown> = {};
    for (const key in cleanEntry) {
      if (Object.hasOwn(cleanEntry, key) && key !== "args" && key !== "scopes" && key !== "error") {
        stripped[key] = Reflect.get(cleanEntry, key);
      }
    }
    if (boundedError !== undefined) stripped["error"] = boundedError;
    const nextBase = JSON.stringify(stripped);
    const nextExtras: string[] = [];
    if (boundedScopes !== undefined) nextExtras.push(`"scopes":${JSON.stringify(boundedScopes)}`);
    if (truncArgs !== null) nextExtras.push(`"args":${truncArgs}`);
    return nextExtras.length === 0
      ? nextBase
      : `${nextBase.slice(0, -1)},${nextExtras.join(",")}}`;
  };
  json = buildBounded();
  if (Buffer.byteLength(json, "utf-8") > MAX_AUDIT_LINE_BYTES && boundedError !== undefined) {
    boundedError = "[TRUNCATED]";
    json = buildBounded();
  }
  if (Buffer.byteLength(json, "utf-8") > MAX_AUDIT_LINE_BYTES) {
    boundedScopes = undefined;
    json = buildBounded();
  }
  return { json, argsJson: truncArgs };
}

function buildBufferedAuditEntry(cleanEntry: AuditLogInput): BufferedAuditEntry {
  const scopesJson =
    cleanEntry.scopes !== undefined ? JSON.stringify(cleanEntry.scopes) : null;
  const cleanArgs = cleanEntry.args;
  let argsJson: string | null;
  let baseJson: string;
  let rowEntry: AuditInsertRow;
  if (cleanEntry.scopes !== undefined || cleanArgs !== undefined) {
    rowEntry = {
      timestamp: cleanEntry.timestamp,
      requestId: cleanEntry.requestId,
      tool: cleanEntry.tool,
      category: cleanEntry.category,
      scope: cleanEntry.scope,
      durationMs: cleanEntry.durationMs,
      success: cleanEntry.success,
      ...(cleanEntry.status !== undefined ? { status: cleanEntry.status } : {}),
      ...(cleanEntry.user !== undefined ? { user: cleanEntry.user } : {}),
      ...(cleanEntry.tokenEstimate !== undefined ? { tokenEstimate: cleanEntry.tokenEstimate } : {}),
      ...(cleanEntry.completionTokens !== undefined ? { completionTokens: cleanEntry.completionTokens } : {}),
      ...(cleanEntry.error !== undefined ? { error: cleanEntry.error } : {}),
      ...(cleanEntry.backup !== undefined ? { backup: cleanEntry.backup } : {}),
    };
    baseJson = JSON.stringify(rowEntry);
  } else {
    baseJson = JSON.stringify(cleanEntry);
    rowEntry = cleanEntry;
  }
  const extras: string[] = [];
  if (scopesJson !== null) extras.push(`"scopes":${scopesJson}`);
  try {
    argsJson = cleanArgs ? JSON.stringify(cleanArgs) : null;
    if (argsJson !== null) {
      const argsBytes =
        argsJson.length * 3 > MAX_AUDIT_ARGS_BYTES
          ? Buffer.byteLength(argsJson, "utf-8")
          : argsJson.length;
      if (argsBytes > MAX_AUDIT_ARGS_BYTES) {
        argsJson = JSON.stringify({ _truncated: true, originalBytes: argsBytes });
      }
      extras.push(`"args":${argsJson}`);
    }
  } catch {
    argsJson = '{"error":"Unserializable args"}';
    extras.push(`"args":${argsJson}`);
  }
  let json = extras.length === 0 ? baseJson : `${baseJson.slice(0, -1)},${extras.join(",")}}`;
  const lineBytes =
    json.length * 3 > MAX_AUDIT_LINE_BYTES
      ? Buffer.byteLength(json, "utf-8")
      : json.length;
  if (lineBytes > MAX_AUDIT_LINE_BYTES) {
    const bounded = boundAuditLineToCap(cleanEntry, baseJson, scopesJson, lineBytes);
    json = bounded.json;
    argsJson = bounded.argsJson;
  }
  return { json, entry: rowEntry, scopesJson, argsJson };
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
      this.buffer.push(buildBufferedAuditEntry(cleanEntry));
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
            await appendAuditFileNoFollow(this.config.logPath, payload);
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
          if (!this.closed && this.buffer.length > 0) {
            this.scheduleFlush();
          }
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
      const fh = await openAuditReadNoFollow(this.config.logPath);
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
        const info = await lstatAuditNoSymlink(this.config.logPath);
        this.estimatedLogBytes = info ? info.size : 0;
      }
      if (this.estimatedLogBytes < this.config.maxSizeBytes) return;
      const info = await lstatAuditNoSymlink(this.config.logPath);
      if (!info || info.size < this.config.maxSizeBytes) {
        this.estimatedLogBytes = info ? info.size : 0;
        return;
      }

      await rotateAuditFilesNoFollow(this.config.logPath);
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

      const rawLimit = filters.limit ?? 50;
      const limit = Math.min(Math.max(1, Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 50), 1000);
      const rawOffset = filters.offset ?? 0;
      const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.trunc(rawOffset) : 0);
      const countSql = `SELECT COUNT(*) as c FROM audit_logs${whereClause}`;
      const countRow: unknown = getCachedAuditSearchStmt(db, countSql).get(...params);
      const totalCount = isRecord(countRow) ? getNumber(countRow, "c") : 0;
      if (totalCount === 0 || offset >= totalCount) {
        return { entries: [], totalCount };
      }

      const sql = `WITH top_ids AS (SELECT id FROM audit_logs${whereClause} ORDER BY timestamp DESC, id DESC LIMIT ? OFFSET ?) SELECT a.* FROM top_ids CROSS JOIN audit_logs a ON a.id = top_ids.id ORDER BY a.timestamp DESC, a.id DESC`;
      const rows: unknown[] = getCachedAuditSearchStmt(db, sql).all(...params, limit, offset);

      return { entries: rows.map((row) => mapRowToAuditEntry(row)), totalCount };
    } catch (err) {
      const msg = sanitizeLogText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[AUDIT] SystemDb search failed: ${msg}\n`);
      throw new Error(`Audit log search failed: ${msg}`, { cause: err });
    }
  }
}
