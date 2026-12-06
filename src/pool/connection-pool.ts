/**
 * mysql-mcp - Connection Pool Manager
 *
 * Wraps mysql2 connection pooling with health monitoring,
 * statistics tracking, and graceful shutdown support.
 */

import mysql from "mysql2/promise";
import type { Pool, PoolConnection } from "mysql2/promise";
import type { ExecuteValues } from "mysql2";
import type { PoolConfig, PoolStats, HealthStatus } from "../types/index.js";
import { PoolError, ConnectionError } from "../types/modules/errors.js";
import { logger } from "../utils/logger.js";
import { getErrorCode, isRecord, toError } from "../utils/type-guards.js";

function isExecuteScalar(
  v: unknown,
): v is string | number | bigint | boolean | Date | Uint8Array | null {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint" ||
    typeof v === "boolean" ||
    v instanceof Date ||
    v instanceof Uint8Array
  );
}

function isPlainExecuteArray(params: unknown[]): params is ExecuteValues[] {
  for (const v of params) {
    if (!isExecuteScalar(v)) return false;
  }
  return true;
}

/** [BOUNDARY] Coerce an arbitrary param into a prepared-statement value. */
export function toExecuteValue(v: unknown): ExecuteValues {
  if (isExecuteScalar(v)) {
    return v;
  }
  return v === undefined ? null : JSON.stringify(v);
}

/** Fast-path parameterized query values without reallocating when all elements are scalar/Date/null. */
export function toExecuteParams(params: unknown[]): ExecuteValues[] {
  return isPlainExecuteArray(params) ? params : params.map(toExecuteValue);
}

/**
 * Connection pool configuration with defaults
 */
export interface ConnectionPoolConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  initializationSql?: string[];
  pool?: PoolConfig;
  ssl?: boolean | string | mysql.SslOptions;
  charset?: string;
  timezone?: string;
  connectTimeout?: number;
  dateStrings?: boolean;
}

/**
 * Connection pool wrapper with statistics and health monitoring
 */
export class ConnectionPool {
  private pool: Pool | null = null;
  private config: ConnectionPoolConfig;
  private initializedConnections = new WeakSet();
  private stats: PoolStats = {
    total: 0,
    active: 0,
    idle: 0,
    waiting: 0,
    totalQueries: 0,
  };
  private isShuttingDown = false;

  constructor(config: ConnectionPoolConfig) {
    this.config = config;
  }

  private normalizeSslOption(
    rawSsl: boolean | string | mysql.SslOptions | undefined,
  ): string | mysql.SslOptions | undefined {
    if (typeof rawSsl === "boolean") {
      return rawSsl ? {} : undefined;
    }
    if (typeof rawSsl === "string") {
      const lower = rawSsl.trim().toLowerCase();
      if (lower === "true" || lower === "1") return {};
      if (lower === "false" || lower === "0" || lower === "") return undefined;
      return rawSsl;
    }
    return rawSsl;
  }

  private buildMysqlPoolOptions(): mysql.PoolOptions {
    const poolConfig = this.config.pool ?? {};
    const sslOption = this.normalizeSslOption(this.config.ssl);
    return {
      host: this.config.host,
      port: this.config.port,
      user: this.config.user,
      password: this.config.password,
      database: this.config.database,
      connectionLimit: poolConfig.connectionLimit ?? 10,
      waitForConnections: poolConfig.waitForConnections ?? true,
      queueLimit: poolConfig.queueLimit ?? 100,
      connectTimeout: this.config.connectTimeout ?? 30000,
      charset: this.config.charset ?? "utf8mb4",
      timezone: this.config.timezone ?? "local",
      dateStrings: this.config.dateStrings ?? true,
      ...(sslOption !== undefined ? { ssl: sslOption } : {}),
      enableKeepAlive: poolConfig.enableKeepAlive ?? true,
      keepAliveInitialDelay: poolConfig.keepAliveInitialDelay ?? 0,
      ...(poolConfig.idleTimeout !== undefined ? { idleTimeout: poolConfig.idleTimeout } : {}),
      supportBigNumbers: true,
      bigNumberStrings: false,
      namedPlaceholders: false,
      Promise: Promise,
    };
  }

  private formatPoolInitError(error: unknown): string {
    if (
      error instanceof Error &&
      error.name === "AggregateError" &&
      "errors" in error &&
      Array.isArray(error.errors)
    ) {
      return error.errors
        .map((e) => (e instanceof Error ? e.message : String(e)))
        .join(", ");
    }
    return error instanceof Error ? error.message : String(error);
  }

  /**
   * Initialize the connection pool
   */
  async initialize(): Promise<void> {
    if (this.pool) {
      logger.warn("Connection pool already initialized");
      return;
    }

    const poolConfig = this.config.pool ?? {};
    try {
      this.pool = mysql.createPool(this.buildMysqlPoolOptions());
      const connection = await this.pool.getConnection();
      try {
        await this.initializeConnection(connection);
      } finally {
        connection.release();
      }

      logger.info("Connection pool initialized", {
        host: this.config.host,
        port: this.config.port,
        database: this.config.database,
        connectionLimit: poolConfig.connectionLimit ?? 10,
      });
    } catch (error) {
      const failedPool = this.pool;
      this.pool = null;
      if (failedPool !== null) {
        await failedPool.end().catch(() => undefined);
      }
      throw new ConnectionError(
        `Failed to initialize connection pool: ${this.formatPoolInitError(error)}`,
        { host: this.config.host, port: this.config.port, database: this.config.database },
      );
    }
  }

  private async acquireWithTimeout(): Promise<PoolConnection> {
    if (!this.pool) {
      throw new PoolError("Connection pool not initialized");
    }
    const configuredTimeout = this.config.pool?.acquireTimeout;
    const timeoutMs = configuredTimeout ?? 30_000;
    if (timeoutMs <= 0) {
      return this.pool.getConnection();
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // [INVARIANT]: Late-resolving getConnection() after Promise.race timeout must release conn and sink rejections to prevent pool leaks.
    const rawAcquire = this.pool.getConnection().then((conn) => {
      if (timedOut) {
        conn.release();
      }
      return conn;
    });
    rawAcquire.catch(() => undefined);

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(
          new PoolError(
            `Timed out waiting for connection after ${String(timeoutMs)}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([rawAcquire, timeoutPromise]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  /** [INVARIANT] mysql2/promise allocates a fresh PromisePoolConnection wrapper per acquire; key WeakSet on the underlying core connection. */
  private getCoreConnectionKey(connection: PoolConnection): object {
    if (isRecord(connection)) {
      const inner = connection.connection;
      if (typeof inner === "object" && inner !== null) {
        return inner;
      }
    }
    return connection;
  }

  private async initializeConnection(connection: PoolConnection): Promise<void> {
    const connKey = this.getCoreConnectionKey(connection);
    if (this.initializedConnections.has(connKey)) return;
    try {
      await connection.query(
        "SET SESSION sql_mode = 'STRICT_ALL_TABLES,STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION'",
      );
      if (this.config.initializationSql && this.config.initializationSql.length > 0) {
        await this.config.initializationSql.reduce(
          (chain, sql) => chain.then(async () => { await connection.query(sql); }),
          Promise.resolve(),
        );
      }
      this.initializedConnections.add(connKey);
    } catch (error) {
      const err = toError(error);
      throw new PoolError(`Failed to initialize connection: ${err.message}`);
    }
  }

  /**
   * Get a connection from the pool
   */
  async getConnection(): Promise<PoolConnection> {
    if (!this.pool) {
      throw new PoolError("Connection pool not initialized");
    }

    if (this.isShuttingDown) {
      throw new PoolError("Connection pool is shutting down");
    }

    try {
      const connection = await this.acquireWithTimeout();
      try {
        await this.initializeConnection(connection);
      } catch (initError) {
        connection.release();
        throw initError;
      }
      this.stats.active++;
      return connection;
    } catch (error) {
      const err = toError(error);
      throw new PoolError(`Failed to get connection: ${err.message}`);
    }
  }

  /**
   * Release a connection back to the pool
   */
  releaseConnection(connection: PoolConnection): void {
    try {
      connection.release();
      this.stats.active = Math.max(0, this.stats.active - 1);
    } catch (error) {
      logger.error("Error releasing connection", { error: String(error) });
    }
  }

  /**
   * Destroy a dirty connection instead of returning it to the pool, decrementing active count.
   */
  destroyConnection(connection: PoolConnection): void {
    try {
      const destroyFn: unknown = Reflect.get(connection, "destroy");
      if (typeof destroyFn === "function") {
        Reflect.apply(destroyFn, connection, []);
      } else {
        connection.release();
      }
      this.stats.active = Math.max(0, this.stats.active - 1);
    } catch (error) {
      logger.error("Error destroying connection", { error: String(error) });
    }
  }

  /**
   * Execute a query using a pooled connection
   * Returns full result tuple [rows, fields] for compatibility with rawQuery
   */
  async query<T extends mysql.QueryResult = mysql.QueryResult>(
    sql: string,
    params?: unknown[],
  ): Promise<[T, mysql.FieldPacket[]]> {
    if (!this.pool) {
      throw new PoolError("Connection pool not initialized");
    }

    this.stats.totalQueries++;

    const connection = await this.getConnection();
    try {
      return await connection.query<T>(
        sql,
        params !== undefined ? toExecuteParams(params) : undefined,
      );
    } catch (error) {
      const err = toError(error);
      throw new PoolError(`Query failed: ${err.message}`, { sql }, getErrorCode(error));
    } finally {
      this.releaseConnection(connection);
    }
  }

  /**
   * Execute a query and return full result with metadata
   */
  async execute<T extends mysql.QueryResult = mysql.QueryResult>(
    sql: string,
    params?: unknown[],
  ): Promise<[T, mysql.FieldPacket[]]> {
    if (!this.pool) {
      throw new PoolError("Connection pool not initialized");
    }

    this.stats.totalQueries++;

    const connection = await this.getConnection();
    try {
      return await connection.execute<T>(
        sql,
        params !== undefined ? toExecuteParams(params) : undefined,
      );
    } catch (error) {
      const err = toError(error);
      throw new PoolError(`Execute failed: ${err.message}`, { sql }, getErrorCode(error));
    } finally {
      this.releaseConnection(connection);
    }
  }

  /**
   * Get pool statistics
   */
  getStats(): PoolStats {
    if (!this.pool) {
      return this.stats;
    }

    // mysql2 pool doesn't expose detailed stats directly
    // We track what we can
    return {
      ...this.stats,
      total: this.config.pool?.connectionLimit ?? 10,
      idle: Math.max(0, (this.config.pool?.connectionLimit ?? 10) - this.stats.active),
    };
  }

  private inflightHealthCheck: Promise<HealthStatus> | null = null;

  /**
   * Check pool health (coalesced across concurrent callers)
   */
  async checkHealth(): Promise<HealthStatus> {
    if (!this.pool) {
      return {
        connected: false,
        error: "Pool not initialized",
      };
    }

    if (this.inflightHealthCheck !== null) {
      return this.inflightHealthCheck;
    }

    const pending = this.executeHealthCheck().finally(() => {
      if (this.inflightHealthCheck === pending) {
        this.inflightHealthCheck = null;
      }
    });
    this.inflightHealthCheck = pending;
    return pending;
  }

  private async executeHealthCheck(): Promise<HealthStatus> {
    const startTime = Date.now();

    try {
      const connection = await this.acquireWithTimeout();
      try {
        // Get server version (also verifies connection liveness in 1 RTT)
        const [rows] = await connection.query("SELECT VERSION() as version");
        const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
        const version =
          isRecord(first) && typeof first["version"] === "string"
            ? first["version"]
            : undefined;

        const latencyMs = Date.now() - startTime;

        return {
          connected: true,
          latencyMs,
          version,
          poolStats: this.getStats(),
        };
      } finally {
        connection.release();
      }
    } catch (error) {
      return {
        connected: false,
        latencyMs: Date.now() - startTime,
        error: String(error),
        poolStats: this.getStats(),
      };
    }
  }

  /**
   * Gracefully shutdown the pool
   */
  async shutdown(): Promise<void> {
    if (!this.pool) {
      return;
    }

    this.isShuttingDown = true;
    logger.info("Shutting down connection pool...");

    try {
      await this.pool.end();
      this.pool = null;
      logger.info("Connection pool shut down successfully");
    } catch (error) {
      logger.error("Error shutting down connection pool", {
        error: String(error),
      });
      throw error;
    }
  }

  /**
   * Check if pool is initialized
   */
  isInitialized(): boolean {
    return this.pool !== null;
  }

  /**
   * Check if pool is shutting down
   */
  isClosing(): boolean {
    return this.isShuttingDown;
  }
}
