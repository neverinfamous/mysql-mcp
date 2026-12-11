import type { MySQLAdapter } from "./mysql-adapter.js";
import type { PoolConnection, FieldPacket } from "mysql2/promise";
import type { QueryResult } from "../../../types/index.js";
import { ConnectionError, QueryError, TransactionError } from "../../../types/modules/errors.js";
import { toExecuteParams } from "../../../pool/connection-pool.js";
import { getErrorCode, isRecord, toError } from "../../../utils/type-guards.js";
import {
  assertWriteAllowedInContext,
  isReadonlyContextActive,
  isReadOnlyMysqlStatement,
} from "../../../codemode/readonly-context.js";

function isRecordArray(arr: unknown[]): arr is Record<string, unknown>[] {
  for (const item of arr) {
    if (!isRecord(item)) return false;
  }
  return true;
}

interface ResultInfo {
  affectedRows?: number;
  insertId?: number | bigint;
  warningStatus?: number;
}

function toResultInfo(val: unknown): ResultInfo {
  const info: ResultInfo = {};
  if (!isRecord(val)) return info;
  const { affectedRows, insertId, warningStatus } = val;
  if (typeof affectedRows === "number") info.affectedRows = affectedRows;
  if (typeof insertId === "number" || typeof insertId === "bigint") {
    info.insertId = insertId;
  }
  if (typeof warningStatus === "number") info.warningStatus = warningStatus;
  return info;
}

const MAX_UNSUPPORTED_PS_CACHE = 500;

export class QueryExecutor {
  private readonly unsupportedPsSql = new Set<string>();

  constructor(private adapter: MySQLAdapter) {}

  private rememberUnsupportedPs(sql: string): void {
    if (this.unsupportedPsSql.size >= MAX_UNSUPPORTED_PS_CACHE) {
      const oldest = this.unsupportedPsSql.values().next().value;
      if (oldest !== undefined) {
        this.unsupportedPsSql.delete(oldest);
      }
    }
    this.unsupportedPsSql.add(sql);
  }

  async executeQuery(
    sql: string,
    params?: unknown[],
    transactionId?: string,
    skipReadonlyCheck = false,
  ): Promise<QueryResult> {
    if (!skipReadonlyCheck && isReadonlyContextActive() && !isReadOnlyMysqlStatement(sql)) {
      assertWriteAllowedInContext("write query");
    }
    if (!this.adapter.pool || !this.adapter.isConnected()) {
      await this.adapter.ensureConnection();
    }
    if (!this.adapter.pool) {
      throw new ConnectionError("Not connected to database");
    }

    if (transactionId) {
      const conn = this.adapter.getTransactionConnection(transactionId);
      if (!conn) {
        throw new TransactionError(`Invalid transaction ID: ${transactionId}`);
      }
      this.adapter.touchTransaction(transactionId);
      return this.executeOnConnection(conn, sql, params, true);
    }

    const startTime = Date.now();

    try {
      let results, fields;
      if (!params || params.length === 0) {
        [results, fields] = await this.adapter.pool.query(sql);
      } else if (this.unsupportedPsSql.has(sql)) {
        [results, fields] = await this.adapter.pool.query(sql, params);
      } else {
        [results, fields] = await this.adapter.pool.execute(sql, params);
      }
      return this.processExecutionResult(results, fields, startTime);
    } catch (error) {
      if (this.isUnsupportedPreparedStatementError(error)) {
        this.rememberUnsupportedPs(sql);
        try {
          const [results, fields] = await this.adapter.pool.query(
            sql,
            params,
          );
          return this.processExecutionResult(results, fields, startTime);
        } catch (fallbackError) {
          const err = toError(fallbackError);
          throw new QueryError(`Query fallback failed: ${err.message}`, { sql });
        }
      }
      const err = toError(error);
      throw new QueryError(`Query failed: ${err.message}`, { sql });
    }
  }

  async executeOnConnection(
    connection: PoolConnection,
    sql: string,
    params?: unknown[],
    skipReadonlyCheck = false,
  ): Promise<QueryResult> {
    if (!skipReadonlyCheck && isReadonlyContextActive() && !isReadOnlyMysqlStatement(sql)) {
      assertWriteAllowedInContext("write query");
    }
    const startTime = Date.now();

    try {
      let results, fields;
      if (!params || params.length === 0) {
        [results, fields] = await connection.query(sql);
      } else if (this.unsupportedPsSql.has(sql)) {
        [results, fields] = await connection.query(sql, toExecuteParams(params));
      } else {
        [results, fields] = await connection.execute(
          sql,
          toExecuteParams(params),
        );
      }
      return this.processExecutionResult(results, fields, startTime);
    } catch (error) {
      if (this.isUnsupportedPreparedStatementError(error)) {
        this.rememberUnsupportedPs(sql);
        try {
          const [results, fields] = await connection.query(
            sql,
            params !== undefined ? toExecuteParams(params) : undefined,
          );
          return this.processExecutionResult(results, fields, startTime);
        } catch (fallbackError) {
          const err = toError(fallbackError);
          throw new QueryError(`Query fallback failed: ${err.message}`, { sql });
        }
      }
      const err = toError(error);
      throw new QueryError(`Query failed: ${err.message}`, { sql });
    }
  }

  async rawQuery(sql: string): Promise<QueryResult> {
    if (isReadonlyContextActive() && !isReadOnlyMysqlStatement(sql)) {
      assertWriteAllowedInContext("raw write query");
    }
    if (!this.adapter.pool || !this.adapter.isConnected()) {
      await this.adapter.ensureConnection();
    }
    if (!this.adapter.pool) {
      throw new ConnectionError("Not connected");
    }

    const startTime = Date.now();

    try {
      const [results, fields] = await this.adapter.pool.query(sql);
      return this.processExecutionResult(results, fields, startTime);
    } catch (error) {
      const err = toError(error);
      throw new QueryError(`Raw query failed: ${err.message}`, { sql });
    }
  }

  // [AGENT-HINT]: Also catches ProxySQL "connection is locked to hostgroup" so multiplexed queries fall back to text protocol and cache in unsupportedPsSql.
  private isUnsupportedPreparedStatementError(error: unknown): boolean {
    const code = getErrorCode(error);
    const message =
      error instanceof Error
        ? error.message
        : isRecord(error) && typeof error["message"] === "string"
          ? error["message"]
          : "";

    return (
      code === "ER_UNSUPPORTED_PS" ||
      message.toLowerCase().includes("not supported") ||
      message.includes("ER_UNSUPPORTED_PS") ||
      message.includes("connection is locked to hostgroup")
    );
  }


  private processExecutionResult(
    results: unknown,
    fields: FieldPacket[] | undefined,
    startTime: number,
  ): QueryResult {
    const executionTimeMs = Date.now() - startTime;

    if (Array.isArray(results)) {
      const first: unknown = results[0];
      if (Array.isArray(first)) {
        return { rows: isRecordArray(first) ? first : first.filter(isRecord), executionTimeMs };
      }

      if (
        results.length > 0 &&
        typeof results[0] === "object" &&
        results[0] !== null &&
        "affectedRows" in results[0] &&
        !("Table" in results[0]) &&
        !("name" in results[0])
      ) {
        const resultInfo = toResultInfo(results[0]);
        return {
          ...(resultInfo.affectedRows !== undefined ? { rowsAffected: resultInfo.affectedRows } : {}),
          ...(resultInfo.insertId !== undefined ? { lastInsertId: resultInfo.insertId } : {}),
          ...(resultInfo.warningStatus !== undefined ? { warningCount: resultInfo.warningStatus } : {}),
          executionTimeMs,
        };
      }

      return {
        rows: isRecordArray(results) ? results : results.filter(isRecord),
        executionTimeMs,
        ...(Array.isArray(fields)
          ? {
              columns: fields.map((f) => ({
                name: f.name,
                type: this.adapter.getTypeName(f.type ?? 0),
              })),
            }
          : {}),
      };
    }

    const resultInfo = toResultInfo(results);

    return {
      ...(resultInfo.affectedRows !== undefined ? { rowsAffected: resultInfo.affectedRows } : {}),
      ...(resultInfo.insertId !== undefined ? { lastInsertId: resultInfo.insertId } : {}),
      ...(resultInfo.warningStatus !== undefined ? { warningCount: resultInfo.warningStatus } : {}),
      executionTimeMs,
    };
  }
}
