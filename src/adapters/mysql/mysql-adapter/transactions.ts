import type { PoolConnection } from "mysql2/promise";
import type { MySQLAdapter } from "./mysql-adapter.js";
import { isRecord } from "../../../utils/type-guards.js";
import { ConnectionError, TransactionError } from "../../../types/index.js";
import { assertWriteAllowedInContext } from "../../../codemode/readonly-context.js";

export class TransactionManager {
  constructor(private adapter: MySQLAdapter) {}

  /** Restore session isolation level (if overridden), clean maps, and release connection. */
  private async resetAndReleaseConnection(
    transactionId: string,
    connection: PoolConnection,
  ): Promise<void> {
    const origIso = this.adapter.origIsolationLevels.get(transactionId);
    if (origIso) {
      try {
        await connection.query(
          `SET SESSION TRANSACTION ISOLATION LEVEL ${origIso}`,
        );
      } catch {
        // Ignore reset errors on dead/closed connections
      }
      this.adapter.origIsolationLevels.delete(transactionId);
    }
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

    const VALID_ISOLATION_LEVELS = [
      "READ UNCOMMITTED",
      "READ COMMITTED",
      "REPEATABLE READ",
      "SERIALIZABLE",
    ];
    if (
      isolationLevel &&
      !VALID_ISOLATION_LEVELS.includes(isolationLevel.toUpperCase())
    ) {
      throw new TransactionError(
        `Invalid isolation level: ${isolationLevel}. Must be one of: ${VALID_ISOLATION_LEVELS.join(", ")}`,
      );
    }

    const connection = await this.adapter.pool.getConnection();
    const transactionId = crypto.randomUUID();

    try {
      if (isolationLevel) {
        const [rows] = await connection.query(
          "SELECT @@SESSION.transaction_isolation AS iso",
        );
        const first: unknown = Array.isArray(rows) ? rows[0] : undefined;
        if (isRecord(first) && typeof first["iso"] === "string") {
          const origIso = first["iso"].replace("-", " ");
          this.adapter.origIsolationLevels.set(transactionId, origIso);
        }

        await connection.query(
          `SET SESSION TRANSACTION ISOLATION LEVEL ${isolationLevel}`,
        );
      }
      await connection.beginTransaction();
      this.adapter.activeTransactions.set(transactionId, connection);
      return transactionId;
    } catch (error) {
      await this.resetAndReleaseConnection(transactionId, connection);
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
      await this.resetAndReleaseConnection(transactionId, connection);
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
      await this.resetAndReleaseConnection(transactionId, connection);
    }
  }
}
