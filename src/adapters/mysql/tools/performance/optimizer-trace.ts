/**
 * MySQL Performance Tools - Optimizer Trace
 *
 * Extracted from optimization.ts for modularity and trace bounds safety.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import type { PoolConnection } from "mysql2/promise";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  preprocessQueryOnlyParams,
  OptimizerTraceOutputSchema,
} from "../../schemas/index.js";
import { validateSqlSafety } from "../../../database-adapter/validation.js";
import { z } from "zod";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { logger } from "../../../../utils/logger.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { buildTraceResponse } from "./optimizer-trace-helpers.js";

const OptimizerTraceSchemaBase = z
  .object({
    query: z.string().max(100_000).optional().describe("Query to trace"),
    sql: z.string().max(100_000).optional().describe("Alias for query"),
    summary: z
      .boolean()
      .optional()
      .describe(
        "If true (default), returns only key optimization decisions to save tokens. Set to false for the full trace.",
      ),
    table: z
      .string()
      .max(130)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query.",
      ),
    tableName: z
      .string()
      .max(130)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query.",
      ),
    schema: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database.",
      ),
    database: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database.",
      ),
    db: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database.",
      ),
  })
  .strict();

const OptimizerTraceSchema = z
  .preprocess(
    preprocessQueryOnlyParams,
    z
      .object({
        query: z.string().max(100_000).optional(),
        sql: z.string().max(100_000).optional(),
        summary: z.boolean().optional(),
        table: z.string().max(130).optional(),
        tableName: z.string().max(130).optional(),
        schema: z.string().max(64).optional(),
        database: z.string().max(64).optional(),
        db: z.string().max(64).optional(),
      })
      .strict()
      .refine(
        (data) =>
          !data.table &&
          !data.tableName &&
          !data.schema &&
          !data.database &&
          !data.db,
        {
          message:
            "Anti-Hallucination Hint: mysql_optimizer_trace executes against the current database and expects a query. It does NOT accept a table, schema, database, or db string.",
        },
      ),
  )
  .transform((data) => ({
    query: data.query ?? data.sql ?? "",
    summary: data.summary ?? true,
  }))
  .refine((data) => data.query !== "", {
    message: "query (or sql alias) is required",
  })
  .refine((data) => /^\s*(SELECT|WITH)\b/i.test(data.query), {
    message:
      "Anti-Hallucination Hint: Optimizer trace actually executes the query and can mutate data. Only SELECT or WITH queries are permitted.",
  });

// [INVARIANT]: Pooled connection must disable optimizer_trace and ROLLBACK, or destroyConnection() on reset failure.
async function cleanupOptimizerTraceConnection(
  adapter: MySQLAdapter,
  connection: PoolConnection | null,
  tracingEnabled: boolean,
  inTransaction: boolean,
): Promise<void> {
  if (connection === null) return;
  let shouldDestroy = false;
  if (tracingEnabled) {
    try {
      await connection.query('SET optimizer_trace="enabled=off"');
    } catch (resetErr) {
      shouldDestroy = true;
      logger.debug("Best-effort optimizer_trace reset failed", { error: String(resetErr) });
    }
  }
  if (inTransaction) {
    try {
      await connection.query("ROLLBACK");
    } catch (rollbackErr) {
      shouldDestroy = true;
      logger.debug("Best-effort optimizer_trace rollback failed", { error: String(rollbackErr) });
    }
  }
  const activePool = adapter.getPool();
  if (shouldDestroy && typeof activePool?.destroyConnection === "function") {
    activePool.destroyConnection(connection);
  } else {
    activePool?.releaseConnection(connection);
  }
}

/**
 * Capture and return MySQL optimizer trace for a read-only SELECT/WITH query.
 */
export function createOptimizerTraceTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_optimizer_trace",
    title: "MySQL Optimizer Trace",
    description: "Get detailed optimizer trace for a query.",
    group: "optimization",
    inputSchema: OptimizerTraceSchemaBase,
    outputSchema: OptimizerTraceOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      let inTransaction = false;
      let tracingEnabled = false;
      let connection: PoolConnection | null = null;
      try {
        const { query, summary } = OptimizerTraceSchema.parse(params);
        validateSqlSafety(query, true);

        let pool = adapter.getPool();
        if (!pool) {
          await adapter.ensureConnection();
          pool = adapter.getPool();
        }
        if (!pool) throw new Error("Not connected to database");
        connection = await pool.getConnection();

        await connection.query("START TRANSACTION READ ONLY");
        inTransaction = true;
        await connection.query('SET optimizer_trace="enabled=on"');
        tracingEnabled = true;

        try {
          await connection.query(query);
        } catch (err: unknown) {
          return formatHandlerErrorResponse(err);
        }

        let [rows] = await connection.query(
          "SELECT * FROM information_schema.OPTIMIZER_TRACE",
        );
        if (Array.isArray(rows) && rows.length > 0) {
          const firstTraceRow: unknown = rows[0];
          const queryVal = isRecord(firstTraceRow) ? firstTraceRow["QUERY"] : undefined;
          const traceQuery = typeof queryVal === "string" ? queryVal : "";
          if (
            traceQuery.trim().replace(/;+$/, "") !==
            query.trim().replace(/;+$/, "")
          ) {
            rows = [];
          }
        }
        return buildTraceResponse(rows, query, summary);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      } finally {
        await cleanupOptimizerTraceConnection(
          adapter,
          connection,
          tracingEnabled,
          inTransaction,
        );
      }
    },
  };
}
