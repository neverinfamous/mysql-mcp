import type { PoolConnection } from "mysql2/promise";
import type { MySQLAdapter } from "./mysql-adapter.js";
import { ConnectionError, TransactionError } from "../../../types/index.js";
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

export class TransactionManager {
  constructor(private adapter: MySQLAdapter) {}

  /** Clean active transaction map and release connection back to the pool. */
  private resetAndReleaseConnection(
    transactionId: string,
    connection: PoolConnection,
  ): void {
    try {
      if (typeof this.adapter.pool?.releaseConnection === "function") {
        this.adapter.pool.releaseConnection(connection);
      } else {
        connection.release();
      }
    } catch {
      // Ignore release errors
    }
    this.adapter.activeTransactions.delete(transactionId);
  }

  async beginTransaction(isolationLevel?: string): Promise<string> {
    assertWriteAllowedInContext("beginTransaction");
    await this.adapter.ensureConnection();
    if (!this.adapter.pool) {
      throw new ConnectionError("Not connected");
    }

    const normalizedIsolation = isolationLevel?.toUpperCase();
    if (normalizedIsolation && !VALID_ISOLATION_LEVELS.has(normalizedIsolation)) {
      throw new TransactionError(
        `Invalid isolation level: ${isolationLevel}. Must be one of: ${VALID_ISOLATION_LEVEL_LIST.join(", ")}`,
      );
    }

    const connection = await this.adapter.pool.getConnection();
    const transactionId = crypto.randomUUID();

    try {
      if (normalizedIsolation) {
        // Transaction-scoped SET TRANSACTION applies only to the next transaction and auto-reverts.
        await connection.query(
          `SET TRANSACTION ISOLATION LEVEL ${normalizedIsolation}`,
        );
      }
      await connection.beginTransaction();
      this.adapter.activeTransactions.set(transactionId, connection);
      return transactionId;
    } catch (error) {
      this.resetAndReleaseConnection(transactionId, connection);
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

    try {
      await connection.commit();
    } finally {
      this.resetAndReleaseConnection(transactionId, connection);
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

    try {
      await connection.rollback();
    } finally {
      this.resetAndReleaseConnection(transactionId, connection);
    }
  }
}
