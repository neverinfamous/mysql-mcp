/**
 * MySQL Transaction Tools
 *
 * Transaction control operations with savepoint support.
 * 7 tools total.
 */

import type { MySQLAdapter } from "../mysql-adapter/index.js";
import { logger } from "../../../utils/logger.js";
import { validateSqlSafety } from "../../database-adapter/validation.js";
import type { ToolDefinition, RequestContext } from "../../../types/index.js";
import {
  TransactionError,
  MySQLMcpError,
  ErrorCategory,
} from "../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
  formatMysqlError,
} from "./core/error-helpers.js";
import {
  TransactionBeginSchema,
  TransactionBeginSchemaBase,
  TransactionBeginOutputSchema,
  TransactionIdSchema,
  TransactionIdSchemaBase,
  TransactionIdOutputSchema,
  TransactionSavepointSchema,
  TransactionSavepointSchemaBase,
  TransactionSavepointOutputSchema,
  TransactionExecuteSchema,
  TransactionExecuteSchemaBase,
  TransactionExecuteOutputSchema,
} from "../schemas/index.js";
import { WRITE } from "../../../utils/annotations.js";

/**
 * Get all transaction tools
 */
export function getTransactionTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createTransactionBeginTool(adapter),
    createTransactionCommitTool(adapter),
    createTransactionRollbackTool(adapter),
    createTransactionSavepointTool(adapter),
    createTransactionReleaseTool(adapter),
    createTransactionRollbackToTool(adapter),
    createTransactionExecuteTool(adapter),
  ];
}

/**
 * Begin a transaction
 */
function createTransactionBeginTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_begin",
    title: "MySQL Begin Transaction",
    description:
      "Begin a new transaction with optional isolation level. Returns a transaction ID for subsequent operations.",
    group: "transactions",
    inputSchema: TransactionBeginSchemaBase,
    outputSchema: TransactionBeginOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { isolationLevel } = TransactionBeginSchema.parse(params);
        const transactionId = await adapter.beginTransaction(isolationLevel);
        return withTokenEstimate({
          success: true,
          data: {
            transactionId,
            isolationLevel: isolationLevel ?? "REPEATABLE READ (default)",
            message:
              "Transaction started. Use transactionId for commit/rollback operations.",
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Commit a transaction
 */
function createTransactionCommitTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_commit",
    title: "MySQL Commit Transaction",
    description: "Commit a transaction, making all changes permanent.",
    group: "transactions",
    inputSchema: TransactionIdSchemaBase,
    outputSchema: TransactionIdOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      let transactionId: string;
      try {
        const parsed = TransactionIdSchema.parse(params);
        transactionId = parsed.transactionId;
        await adapter.commitTransaction(transactionId);
        return withTokenEstimate({
          success: true,
          data: {
            transactionId,
            message: "Transaction committed successfully.",
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Rollback a transaction
 */
function createTransactionRollbackTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_rollback",
    title: "MySQL Rollback Transaction",
    description: "Rollback a transaction, undoing all changes.",
    group: "transactions",
    inputSchema: TransactionIdSchemaBase,
    outputSchema: TransactionIdOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      let transactionId: string;
      try {
        const parsed = TransactionIdSchema.parse(params);
        transactionId = parsed.transactionId;
        await adapter.rollbackTransaction(transactionId);
        return withTokenEstimate({
          success: true,
          data: {
            transactionId,
            message: "Transaction rolled back.",
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Create a savepoint
 */
function createTransactionSavepointTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_savepoint",
    title: "MySQL Create Savepoint",
    description:
      "Create a savepoint within a transaction for partial rollback.",
    group: "transactions",
    inputSchema: TransactionSavepointSchemaBase,
    outputSchema: TransactionSavepointOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, savepoint } =
          TransactionSavepointSchema.parse(params);

        const connection = adapter.getTransactionConnection(transactionId);
        if (!connection) {
          return formatHandlerErrorResponse(
            new TransactionError(`Transaction not found: ${transactionId}`, undefined, {
              suggestion: "Transaction ID is invalid or has already been committed/rolled back.",
            }),
          );
        }

        // [BOUNDARY]: Use query() instead of execute() - SAVEPOINT not supported in prepared statement protocol
        await connection.query(`SAVEPOINT \`${savepoint}\``);
        return withTokenEstimate({
          success: true,
          data: { transactionId, savepoint },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Release a savepoint
 */
function createTransactionReleaseTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_release",
    title: "MySQL Release Savepoint",
    description: "Release a savepoint, removing it without rolling back.",
    group: "transactions",
    inputSchema: TransactionSavepointSchemaBase,
    outputSchema: TransactionSavepointOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, savepoint } =
          TransactionSavepointSchema.parse(params);

        const connection = adapter.getTransactionConnection(transactionId);
        if (!connection) {
          return formatHandlerErrorResponse(
            new TransactionError(`Transaction not found: ${transactionId}`, undefined, {
              suggestion: "Transaction ID is invalid or has already been committed/rolled back.",
            }),
          );
        }

        // [BOUNDARY]: Use query() instead of execute() - RELEASE SAVEPOINT not supported in prepared statement protocol
        await connection.query(`RELEASE SAVEPOINT \`${savepoint}\``);
        return withTokenEstimate({
          success: true,
          data: {
            transactionId,
            savepoint,
            message: "Savepoint released.",
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Rollback to a savepoint
 */
function createTransactionRollbackToTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_transaction_rollback_to",
    title: "MySQL Rollback to Savepoint",
    description: "Rollback to a savepoint, undoing changes after that point.",
    group: "transactions",
    inputSchema: TransactionSavepointSchemaBase,
    outputSchema: TransactionSavepointOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, savepoint } =
          TransactionSavepointSchema.parse(params);

        const connection = adapter.getTransactionConnection(transactionId);
        if (!connection) {
          return formatHandlerErrorResponse(
            new TransactionError(`Transaction not found: ${transactionId}`, undefined, {
              suggestion: "Transaction ID is invalid or has already been committed/rolled back.",
            }),
          );
        }

        // [BOUNDARY]: Use query() instead of execute() - ROLLBACK TO SAVEPOINT not supported in prepared statement protocol
        await connection.query(`ROLLBACK TO SAVEPOINT \`${savepoint}\``);
        return withTokenEstimate({
          success: true,
          data: {
            transactionId,
            savepoint,
            message: "Rolled back to savepoint.",
          },
        });
      } catch (error) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

function validateTransactionStatements(
  statements: readonly (string | { sql: string; params?: unknown[] } | null | undefined)[],
): void {
  for (const stmt of statements) {
    if (stmt === undefined || stmt === null || stmt === "") continue;
    const sql = typeof stmt === "string" ? stmt : stmt.sql;
    validateSqlSafety(sql, false);
  }
}

async function executeTransactionBatch(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  let parsedParams;
  try {
    parsedParams = TransactionExecuteSchema.parse(params);
    validateTransactionStatements(parsedParams.statements);
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }

  const { statements, isolationLevel } = parsedParams;

  let transactionId: string;
  let connection;
  try {
    transactionId = await adapter.beginTransaction(isolationLevel);
    connection = adapter.getTransactionConnection(transactionId);
    if (!connection) {
      await adapter.rollbackTransaction(transactionId).catch((rollbackErr: unknown) => {
        logger.warn("Best-effort transaction rollback failed", {
          transactionId,
          error: String(rollbackErr),
        });
      });
      return formatHandlerErrorResponse(
        new TransactionError("Failed to get transaction connection"),
      );
    }
  } catch (error) {
    return formatHandlerErrorResponse(error);
  }

  const results: {
    statement: number;
    rowsAffected?: number;
    rows?: Record<string, unknown>[];
    rowCount?: number;
  }[] = [];

  try {
    await statements.reduce(
      (chain, stmt, i) =>
        chain.then(async () => {
          if (stmt === undefined || stmt === null || stmt === "") return;
          const sql = typeof stmt === "string" ? stmt : stmt.sql;
          const stmtParams = typeof stmt === "string" ? undefined : stmt.params;
          const result = await adapter.executeOnConnection(connection, sql, stmtParams);
          if (result.rows) {
            results.push({
              statement: i + 1,
              rows: result.rows,
              rowCount: result.rows.length,
            });
          } else {
            results.push({
              statement: i + 1,
              ...(result.rowsAffected !== undefined ? { rowsAffected: result.rowsAffected } : {}),
            });
          }
        }),
      Promise.resolve(),
    );

    await adapter.commitTransaction(transactionId);
    return withTokenEstimate({
      success: true,
      data: { statementsExecuted: results.length, results },
    });
  } catch (error) {
    let rolledBack = false;
    try {
      await adapter.rollbackTransaction(transactionId);
      rolledBack = true;
    } catch (rollbackErr) {
      logger.warn("Best-effort transaction rollback failed", { transactionId, error: String(rollbackErr) });
    }
    return formatTransactionBatchFailure(error, rolledBack);
  }
}

function formatTransactionBatchFailure(
  error: unknown,
  rolledBack: boolean,
): Record<string, unknown> {
  const cleanMsg = formatMysqlError(error);
  const prefix = rolledBack
    ? "Transaction failed and was rolled back"
    : "Transaction failed (rollback also failed)";
  return {
    ...formatHandlerErrorResponse(
      new MySQLMcpError(
        `${prefix}: ${cleanMsg}`,
        "EXECUTION_ERROR",
        ErrorCategory.QUERY,
        { recoverable: false },
      ),
    ),
    rolledBack,
  };
}

/**
 * Execute multiple statements atomically
 */
function createTransactionExecuteTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_transaction_execute",
    title: "MySQL Atomic Execute",
    description:
      "Execute multiple SQL statements atomically. All statements succeed or all are rolled back.",
    group: "transactions",
    inputSchema: TransactionExecuteSchemaBase,
    outputSchema: TransactionExecuteOutputSchema,
    requiredScopes: ["write"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) =>
      executeTransactionBatch(adapter, params),
  };
}
