import type { PoolConnection } from "mysql2/promise";
import type { MySQLAdapter } from "./mysql-adapter.js";
import { ConnectionError, TransactionError } from "../../../types/modules/errors.js";
import { assertWriteAllowedInContext } from "../../../codemode/readonly-context.js";

const VALID_ISOLATION_LEVEL_LIST = [
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
] as const;

const VALID_ISOLATION_LEVELS: ReadonlySet<string> = new Set(
  VALID_ISOLATION_LEVEL_LIST,
);

const DEFAULT_TX_IDLE_TTL_MS = 5 * 60 * 1000;
const TX_REAPER_INTERVAL_MS = 60 * 1000;

export class TransactionManager {
  private txLastActive = new Map<string, number>();
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private adapter: MySQLAdapter) {}

  touchTransaction(transactionId: string): void {
    if (this.adapter.activeTransactions.has(transactionId)) {
      this.txLastActive.set(transactionId, Date.now());
    }
  }

  stopReaper(): void {
    if (this.reaperTimer !== null) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    this.txLastActive.clear();
  }

  private ensureReaper(): void {
    if (this.reaperTimer !== null) return;
    this.reaperTimer = setInterval(() => {
      void this.reapExpiredTransactions();
    }, TX_REAPER_INTERVAL_MS);
    this.reaperTimer.unref?.();
  }

  private async reapExpiredTransactions(): Promise<void> {
    const cutoff = Date.now() - DEFAULT_TX_IDLE_TTL_MS;
    const expiredIds: string[] = [];
    for (const [id, lastSeen] of this.txLastActive) {
      if (lastSeen < cutoff) expiredIds.push(id);
    }
    if (expiredIds.length === 0) return;

    await Promise.allSettled(
      expiredIds.map(async (id) => {
        const conn = this.adapter.activeTransactions.get(id);
        this.txLastActive.delete(id);
        if (!conn) return;
        let shouldDestroy = false;
        try {
          await conn.rollback();
        } catch {
          shouldDestroy = true;
        } finally {
          this.resetAndReleaseConnection(id, conn, shouldDestroy);
        }
      }),
    );
  }

  /** Clean active transaction map and either destroy dirty connections or release clean ones to the pool. */
  private resetAndReleaseConnection(
    transactionId: string,
    connection: PoolConnection,
    destroy = false,
  ): void {
    try {
      if (destroy && typeof this.adapter.pool?.destroyConnection === "function") {
        this.adapter.pool.destroyConnection(connection);
      } else {
        const destroyFn: unknown = destroy ? Reflect.get(connection, "destroy") : undefined;
        if (destroy && typeof destroyFn === "function") {
          Reflect.apply(destroyFn, connection, []);
        } else if (typeof this.adapter.pool?.releaseConnection === "function") {
          this.adapter.pool.releaseConnection(connection);
        } else {
          connection.release();
        }
      }
    } catch {
      // Ignore release/destroy errors
    }
    this.adapter.activeTransactions.delete(transactionId);
    this.txLastActive.delete(transactionId);
    if (this.adapter.activeTransactions.size === 0 && this.reaperTimer !== null) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
  }

  async beginTransaction(isolationLevel?: string): Promise<string> {
    assertWriteAllowedInContext("beginTransaction");
    await this.adapter.ensureConnection();
    if (!this.adapter.pool) {
      throw new ConnectionError("Not connected");
    }

    const maxActive = this.adapter.getMaxConcurrentTransactions();
    if (this.adapter.activeTransactions.size >= maxActive) {
      await this.reapExpiredTransactions();
      if (this.adapter.activeTransactions.size >= maxActive) {
        throw new TransactionError(
          `Maximum concurrent transactions (${String(maxActive)}) reached. Commit or rollback an active transaction first.`,
        );
      }
    }

    const normalizedIsolation = isolationLevel?.toUpperCase();
    if (normalizedIsolation && !VALID_ISOLATION_LEVELS.has(normalizedIsolation)) {
      throw new TransactionError(
        `Invalid isolation level: ${isolationLevel}. Must be one of: ${VALID_ISOLATION_LEVEL_LIST.join(", ")}`,
      );
    }

    const connection = await this.adapter.pool.getConnection();
    const transactionId = crypto.randomUUID();

    let isolationSet = false;
    try {
      if (normalizedIsolation) {
        // [INVARIANT]: Transaction-scoped SET TRANSACTION applies only to the next transaction; isolationSet triggers dirty-connection eviction on failure.
        isolationSet = true;
        await connection.query(
          `SET TRANSACTION ISOLATION LEVEL ${normalizedIsolation}`,
        );
      }
      await connection.beginTransaction();
      this.adapter.activeTransactions.set(transactionId, connection);
      this.txLastActive.set(transactionId, Date.now());
      this.ensureReaper();
      return transactionId;
    } catch (error) {
      this.resetAndReleaseConnection(transactionId, connection, isolationSet);
      throw new TransactionError(
        `Failed to begin transaction: ${String(error)}`,
      );
    }
  }

  async commitTransaction(transactionId: string): Promise<void> {
    assertWriteAllowedInContext("commitTransaction");
    const connection = this.adapter.activeTransactions.get(transactionId);
    if (!connection) {
      throw new TransactionError(`Transaction not found: ${transactionId}`, undefined, {
        suggestion: "Transaction ID is invalid or has already been committed/rolled back.",
      });
    }

    let shouldDestroy = false;
    try {
      await connection.commit();
    } catch (commitError) {
      try {
        await connection.rollback();
      } catch {
        shouldDestroy = true;
      }
      throw commitError;
    } finally {
      this.resetAndReleaseConnection(transactionId, connection, shouldDestroy);
    }
  }

  async rollbackTransaction(transactionId: string): Promise<void> {
    assertWriteAllowedInContext("rollbackTransaction");
    const connection = this.adapter.activeTransactions.get(transactionId);
    if (!connection) {
      throw new TransactionError(`Transaction not found: ${transactionId}`, undefined, {
        suggestion: "Transaction ID is invalid or has already been committed/rolled back.",
      });
    }

    let shouldDestroy = false;
    try {
      await connection.rollback();
    } catch (rollbackError) {
      shouldDestroy = true;
      throw rollbackError;
    } finally {
      this.resetAndReleaseConnection(transactionId, connection, shouldDestroy);
    }
  }
}
