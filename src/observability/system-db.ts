import type { Database } from "better-sqlite3";
import { logger } from "../utils/logger.js";
import { dirname } from "path";
import { mkdirSync } from "fs";
import { MySQLMcpError, ErrorCategory } from "../types/index.js";
import { isRecord } from "../utils/type-guards.js";

export interface SystemDbConfig {
  dbPath: string;
}

export class SystemDb {
  private db: Database | null = null;
  private readonly config: SystemDbConfig;
  private pruneInterval: ReturnType<typeof setInterval> | null = null;
  private initialPruneTimer: ReturnType<typeof setTimeout> | null = null;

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
    db.transaction(() => {
      for (const [col, stmt] of Object.entries(alterMap)) {
        if (!existing.has(col)) {
          db.exec(stmt);
        }
      }
    }).immediate();
  }

  private initializeSchemaAndMigrations(db: Database): void {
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
        CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_tool ON audit_logs(tool);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON audit_logs(category);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_success ON audit_logs(success);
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
  }

  private schedulePruning(): void {
    if (this.config.dbPath === ":memory:") return;
    this.pruneInterval = setInterval(() => this.prune(), 5 * 60 * 1000);
    this.pruneInterval.unref();
    this.initialPruneTimer = setTimeout(() => {
      this.initialPruneTimer = null;
      this.prune();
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
        mkdirSync(dirname(this.config.dbPath), { recursive: true });
      }

      this.db = new BetterSqlite3(this.config.dbPath);

      // Note: PRAGMA key is intentionally omitted. The Windows prebuild of
      // better-sqlite3-multiple-ciphers treats it as a no-op, meaning all
      // existing audit.sqlite files are plain (unencrypted) SQLite databases.
      // Applying a key in the Alpine Docker build causes SQLCipher to attempt
      // decryption of a plain file → "file is not a database". If real
      // at-rest encryption is required in the future, migrate the database
      // and set consistent cipher parameters across all platforms first.
      this.db.pragma("trusted_schema = OFF");
      this.db.pragma("journal_mode = TRUNCATE");
      this.db.pragma("synchronous = NORMAL");
      this.db.pragma("busy_timeout = 5000");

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
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /**
   * Automatically trims the database to prevent unbounded growth.
   * Keeps the latest 100,000 audit logs and 10,000 metrics snapshots.
   */
  prune(): void {
    if (!this.db) return;
    try {
      const db = this.db;
      db.transaction(() => {
        db.exec(`
          DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT 100000);
          DELETE FROM metrics_snapshots WHERE id NOT IN (SELECT id FROM metrics_snapshots ORDER BY timestamp DESC, id DESC LIMIT 10000);
          DELETE FROM cache_metrics_snapshots WHERE id NOT IN (SELECT id FROM cache_metrics_snapshots ORDER BY timestamp DESC, id DESC LIMIT 10000);
          DELETE FROM resource_metrics_snapshots WHERE id NOT IN (SELECT id FROM resource_metrics_snapshots ORDER BY timestamp DESC, id DESC LIMIT 10000);
        `);
      }).immediate();
    } catch (err) {
      logger.error("Failed to prune SystemDb", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
