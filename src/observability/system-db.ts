import type { Database, Statement } from "better-sqlite3";
import { logger } from "../utils/logger.js";
import { dirname } from "path";
import { mkdir } from "fs/promises";
import { MySQLMcpError, ErrorCategory } from "../types/index.js";
import { isRecord } from "../utils/type-guards.js";

const CURRENT_SCHEMA_VERSION = 3;

const PRUNE_TARGETS: readonly { table: string; limit: number }[] = [
  { table: "audit_logs", limit: 100_000 },
  { table: "metrics_snapshots", limit: 10_000 },
  { table: "cache_metrics_snapshots", limit: 10_000 },
  { table: "resource_metrics_snapshots", limit: 10_000 },
];

const PRUNE_BATCH_SIZE = 1500;
const MAX_PRUNE_BATCHES_PER_TABLE = 67;

interface PruneStmts {
  span: Statement<[]>;
  cutoff: Statement<[number]>;
  deleteBatch: Statement<[string, number]>;
  deleteBatchTx: (ts: string, id: number) => number;
}

const pruneStmtCache = new WeakMap<Database, Map<string, PruneStmts>>();

function getPruneStmts(db: Database, table: string): PruneStmts {
  let byTable = pruneStmtCache.get(db);
  if (!byTable) {
    byTable = new Map<string, PruneStmts>();
    pruneStmtCache.set(db, byTable);
  }
  let cached = byTable.get(table);
  if (cached) return cached;
  const deleteBatch = db.prepare<[string, number]>(
    `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE (timestamp, id) <= (?, ?) ORDER BY timestamp ASC, id ASC LIMIT ${String(PRUNE_BATCH_SIZE)})`,
  );
  const deleteBatchTxRaw = db.transaction((ts: string, id: number) => deleteBatch.run(ts, id).changes);
  const deleteBatchTx = (ts: string, id: number): number => deleteBatchTxRaw.immediate(ts, id);
  cached = {
    span: db.prepare<[]>(
      `SELECT ((SELECT MAX(id) FROM ${table}) - (SELECT MIN(id) FROM ${table}) + 1) AS span`,
    ),
    cutoff: db.prepare<[number]>(
      `SELECT timestamp, id FROM ${table} ORDER BY timestamp DESC, id DESC LIMIT 1 OFFSET ?`,
    ),
    deleteBatch,
    deleteBatchTx,
  };
  byTable.set(table, cached);
  return cached;
}

export interface SystemDbConfig {
  dbPath: string;
}

export class SystemDb {
  private db: Database | null = null;
  private readonly config: SystemDbConfig;
  private pruneInterval: ReturnType<typeof setInterval> | null = null;
  private initialPruneTimer: ReturnType<typeof setTimeout> | null = null;
  private pruneSliceTimer: ReturnType<typeof setImmediate> | null = null;
  private pruneInFlight = false;

  constructor(config: SystemDbConfig) {
    this.config = config;
  }

  public get isMemoryDb(): boolean {
    return this.config.dbPath === ":memory:";
  }

  private ensureTableColumns(
    db: Database,
    table: string,
    alterMap: Record<string, string>,
  ): void {
    const rawRows: unknown = db.pragma(`table_info(${table})`);
    const existing = new Set<string>();
    if (Array.isArray(rawRows)) {
      for (const r of rawRows) {
        if (isRecord(r) && typeof r["name"] === "string") {
          existing.add(r["name"]);
        }
      }
    }
    const missing: string[] = [];
    for (const [col, stmt] of Object.entries(alterMap)) {
      if (!existing.has(col)) {
        missing.push(stmt);
      }
    }
    if (missing.length === 0) return;
    db.transaction(() => {
      for (const stmt of missing) {
        db.exec(stmt);
      }
    }).immediate();
  }

  private createSchemaTables(db: Database): void {
    db.exec(`
        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          requestId TEXT NOT NULL,
          tool TEXT NOT NULL,
          category TEXT NOT NULL,
          scope TEXT NOT NULL,
          user TEXT,
          durationMs INTEGER NOT NULL,
          success INTEGER NOT NULL,
          tokenEstimate INTEGER,
          completionTokens INTEGER,
          error TEXT,
          argsJson TEXT,
          scopesJson TEXT,
          backupPath TEXT
        );
        CREATE TABLE IF NOT EXISTS metrics_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          tool TEXT NOT NULL,
          calls INTEGER NOT NULL,
          errors INTEGER NOT NULL,
          p50 INTEGER NOT NULL,
          p95 INTEGER NOT NULL,
          p99 INTEGER NOT NULL,
          tokens INTEGER NOT NULL,
          completion_tokens INTEGER,
          categories_json TEXT,
          errors_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_metrics_snapshots_timestamp ON metrics_snapshots(timestamp);
        CREATE INDEX IF NOT EXISTS idx_metrics_snapshots_tool ON metrics_snapshots(tool);
        CREATE TABLE IF NOT EXISTS cache_metrics_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          hits INTEGER NOT NULL,
          misses INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS resource_metrics_snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp TEXT NOT NULL,
          uri TEXT NOT NULL,
          reads INTEGER NOT NULL,
          read_bytes INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_resource_metrics_snapshots_timestamp ON resource_metrics_snapshots(timestamp);
        CREATE INDEX IF NOT EXISTS idx_resource_metrics_snapshots_uri ON resource_metrics_snapshots(uri);
      `);
  }

  private initializeSchemaAndMigrations(db: Database): void {
    const versionRaw: unknown = db.pragma("user_version", { simple: true });
    if (typeof versionRaw === "number" && versionRaw >= CURRENT_SCHEMA_VERSION) {
      return;
    }

    this.createSchemaTables(db);
    this.ensureTableColumns(db, "metrics_snapshots", {
      categories_json: "ALTER TABLE metrics_snapshots ADD COLUMN categories_json TEXT",
      errors_json: "ALTER TABLE metrics_snapshots ADD COLUMN errors_json TEXT",
      completion_tokens: "ALTER TABLE metrics_snapshots ADD COLUMN completion_tokens INTEGER DEFAULT 0",
    });
    this.ensureTableColumns(db, "audit_logs", {
      completionTokens: "ALTER TABLE audit_logs ADD COLUMN completionTokens INTEGER DEFAULT 0",
    });
    this.ensureTableColumns(db, "resource_metrics_snapshots", {
      read_bytes: "ALTER TABLE resource_metrics_snapshots ADD COLUMN read_bytes INTEGER DEFAULT 0",
    });

    db.transaction(() => {
      db.exec(`
        DROP INDEX IF EXISTS idx_audit_logs_timestamp;
        DROP INDEX IF EXISTS idx_audit_logs_tool;
        DROP INDEX IF EXISTS idx_audit_logs_category;
        DROP INDEX IF EXISTS idx_audit_logs_success;
        CREATE INDEX IF NOT EXISTS idx_audit_logs_ts_id ON audit_logs(timestamp DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_tool_ts_id ON audit_logs(tool, timestamp DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_cat_ts_id ON audit_logs(category, timestamp DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_succ_ts_id ON audit_logs(success, timestamp DESC, id DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_request_id ON audit_logs(requestId);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_live_deltas ON audit_logs(timestamp, tool, success, durationMs, tokenEstimate, completionTokens) WHERE category != 'resource';
        CREATE INDEX IF NOT EXISTS idx_audit_logs_percentiles ON audit_logs(id DESC, tool, durationMs) WHERE category != 'resource';
        CREATE INDEX IF NOT EXISTS idx_cache_metrics_snapshots_ts_id ON cache_metrics_snapshots(timestamp DESC, id DESC);
      `);
      db.pragma(`user_version = ${String(CURRENT_SCHEMA_VERSION)}`);
    }).immediate();
    db.pragma("optimize");
  }

  private schedulePruning(): void {
    if (this.config.dbPath === ":memory:") return;
    this.pruneInterval = setInterval(() => this.pruneAsync(), 5 * 60 * 1000);
    this.pruneInterval.unref();
    this.initialPruneTimer = setTimeout(() => {
      this.initialPruneTimer = null;
      this.pruneAsync();
    }, 1000);
    this.initialPruneTimer.unref();
  }

  private closeDbQuietly(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      /* ignore close error */
    }
    this.db = null;
  }

  async init(): Promise<void> {
    try {
      const BetterSqlite3 = (await import("better-sqlite3")).default;

      if (this.config.dbPath !== ":memory:") {
        await mkdir(dirname(this.config.dbPath), { recursive: true, mode: 0o700 });
      }

      this.db = new BetterSqlite3(this.config.dbPath);

      // Note: PRAGMA key is intentionally omitted. The Windows prebuild of
      // better-sqlite3-multiple-ciphers treats it as a no-op, meaning all
      // existing audit.sqlite files are plain (unencrypted) SQLite databases.
      // Applying a key in the Alpine Docker build causes SQLCipher to attempt
      // decryption of a plain file → "file is not a database". If real
      // at-rest encryption is required in the future, migrate the database
      // and set consistent cipher parameters across all platforms first.
      // [INVARIANT]: Bootstrap order — disable trusted_schema first and set busy_timeout before WAL.
      this.db.pragma("trusted_schema = OFF");
      this.db.pragma("busy_timeout = 5000");
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("synchronous = NORMAL");
      this.db.pragma("cache_size = -16000");
      this.db.pragma("temp_store = MEMORY");

      this.initializeSchemaAndMigrations(this.db);
      logger.info(`System database initialized at ${this.config.dbPath}`);
      this.schedulePruning();
    } catch (err) {
      logger.error("Failed to initialize SystemDb. better-sqlite3 may not be installed.", {
        error: err instanceof Error ? err.message : String(err),
      });
      this.closeDbQuietly();
      throw err;
    }
  }

  getDb(): Database {
    if (!this.db) {
      throw new MySQLMcpError(
        "SystemDb not initialized",
        "INTERNAL_ERROR",
        ErrorCategory.INTERNAL
      );
    }
    return this.db;
  }

  close(): void {
    if (this.initialPruneTimer) {
      clearTimeout(this.initialPruneTimer);
      this.initialPruneTimer = null;
    }
    if (this.pruneInterval) {
      clearInterval(this.pruneInterval);
      this.pruneInterval = null;
    }
    if (this.pruneSliceTimer) {
      clearImmediate(this.pruneSliceTimer);
      this.pruneSliceTimer = null;
    }
    this.pruneInFlight = false;
    if (this.db) {
      try {
        this.db.pragma("optimize");
      } catch {
        /* ignore optimize error on closing */
      }
      this.db.close();
      this.db = null;
    }
  }

  private collectPendingDeletes(db: Database): { stmts: PruneStmts; ts: string; id: number }[] {
    const pendingDeletes: { stmts: PruneStmts; ts: string; id: number }[] = [];
    const hysteresis = Math.floor(PRUNE_BATCH_SIZE / 5);
    for (const target of PRUNE_TARGETS) {
      const stmts = getPruneStmts(db, target.table);
      const spanRow: unknown = stmts.span.get();
      if (
        !isRecord(spanRow) ||
        typeof spanRow["span"] !== "number" ||
        spanRow["span"] <= target.limit + hysteresis
      ) {
        continue;
      }
      const cutoff: unknown = stmts.cutoff.get(target.limit);
      if (
        isRecord(cutoff) &&
        typeof cutoff["timestamp"] === "string" &&
        typeof cutoff["id"] === "number"
      ) {
        pendingDeletes.push({
          stmts,
          ts: cutoff["timestamp"],
          id: cutoff["id"],
        });
      }
    }
    return pendingDeletes;
  }

  /**
   * Automatically trims the database to prevent unbounded growth.
   * Keeps the latest 100,000 audit logs and 10,000 metrics snapshots.
   */
  prune(): void {
    if (!this.db) return;
    try {
      const db = this.db;
      const pendingDeletes = this.collectPendingDeletes(db);
      if (pendingDeletes.length === 0) return;

      for (const item of pendingDeletes) {
        for (let b = 0; b < MAX_PRUNE_BATCHES_PER_TABLE; b++) {
          const deleted = item.stmts.deleteBatchTx(item.ts, item.id);
          if (deleted < PRUNE_BATCH_SIZE) break;
        }
      }
    } catch (err) {
      logger.error("Failed to prune SystemDb", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // [INVARIANT]: Scheduled background pruning yields between batches via setImmediate to prevent event-loop stalls.
  private pruneAsync(): void {
    if (!this.db || this.pruneInFlight) return;
    this.pruneInFlight = true;
    try {
      const pendingDeletes = this.collectPendingDeletes(this.db);
      if (pendingDeletes.length === 0) {
        this.pruneInFlight = false;
        return;
      }
      let idx = 0;
      let batch = 0;
      const runSlice = (): void => {
        this.pruneSliceTimer = null;
        if (!this.db || idx >= pendingDeletes.length) {
          this.pruneInFlight = false;
          return;
        }
        try {
          const item = pendingDeletes[idx];
          if (item) {
            const deleted = item.stmts.deleteBatchTx(item.ts, item.id);
            batch += 1;
            if (deleted < PRUNE_BATCH_SIZE || batch >= MAX_PRUNE_BATCHES_PER_TABLE) {
              idx += 1;
              batch = 0;
            }
          } else {
            idx += 1;
            batch = 0;
          }
          if (idx < pendingDeletes.length && this.db !== null) {
            this.pruneSliceTimer = setImmediate(runSlice);
            this.pruneSliceTimer.unref();
          } else {
            this.pruneInFlight = false;
          }
        } catch (err) {
          this.pruneInFlight = false;
          logger.error("Failed to prune SystemDb", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };
      this.pruneSliceTimer = setImmediate(runSlice);
      this.pruneSliceTimer.unref();
    } catch (err) {
      this.pruneInFlight = false;
      logger.error("Failed to prune SystemDb", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
