import { z } from "zod";
import {
  preprocessTableParams,
  preprocessQueryOnlyParams,
} from "./preprocess-utils.js";
import { validateSqlSafety } from "../../database-adapter/validation.js";
import { toRecord } from "../../../utils/type-guards.js";
import { coerceStrictInt, coerceStrictNumber } from "../../../utils/validators.js";

// =============================================================================
// Performance Query & Stats Schemas
// =============================================================================

// --- Explain ---
export const ExplainSchemaBase = z.object({
  query: z.string().max(100_000).optional().describe("SQL query to explain"),
  sql: z.string().max(100_000).optional().describe("Alias for query"),
  format: z
    .enum(["TRADITIONAL", "JSON", "TREE"])
    .optional()
    .default("TREE")
    .describe("Output format"),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
}).strict();

export const ExplainSchema = z
  .preprocess(
    (data: unknown) => {
      const processed = preprocessQueryOnlyParams(data);
      if (typeof processed !== "object" || processed === null) return processed;
      const record = { ...toRecord(processed) };
      const tableVal = record["table"] ?? record["tableName"];
      if (tableVal !== undefined) record["table"] = tableVal;
      if (typeof record["format"] === "string") {
        record["format"] = record["format"].toUpperCase();
      }
      return record;
    },
    z.object({
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      format: z
        .enum(["TRADITIONAL", "JSON", "TREE"])
        .optional()
        .default("TREE"),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
    }).strict().refine((data) => !data.schema && !data.database && !data.db, {
      message: "Anti-Hallucination Hint: mysql_explain executes against the current database. It does NOT accept a schema, database, or db string.",
    }),
  )
  .transform((data) => ({
    query: data.query ?? data.sql ?? "",
    format: data.format,
    ...(data.table !== undefined ? { table: data.table } : {}),
  }))
  .refine((data) => !data.table, {
    message: "Anti-Hallucination Hint: mysql_explain expects a query, not a table name.",
  })
  .refine((data) => data.query !== "", {
    message: "query (or sql alias) is required",
  });

// --- ExplainAnalyze ---
export const ExplainAnalyzeSchemaBase = z.object({
  query: z.string().max(100_000).optional().describe("SQL query to analyze"),
  sql: z.string().max(100_000).optional().describe("Alias for query"),
  format: z
    .enum(["TREE"])
    .optional()
    .default("TREE")
    .describe("Output format"),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a table name. This tool expects a query."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
}).strict();

export const ExplainAnalyzeSchema = z
  .preprocess(
    (data: unknown) => {
      const processed = preprocessQueryOnlyParams(data);
      if (typeof processed !== "object" || processed === null) return processed;
      const record = { ...toRecord(processed) };
      const tableVal = record["table"] ?? record["tableName"];
      if (tableVal !== undefined) record["table"] = tableVal;
      if (typeof record["format"] === "string") {
        record["format"] = record["format"].toUpperCase();
      }
      return record;
    },
    z.object({
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      format: z.enum(["TREE"]).optional().default("TREE"),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
    }).strict().refine((data) => !data.schema && !data.database && !data.db, {
      message: "Anti-Hallucination Hint: mysql_explain_analyze executes against the current database. It does NOT accept a schema, database, or db string.",
    }),
  )
  .transform((data) => ({
    query: data.query ?? data.sql ?? "",
    format: data.format,
    ...(data.table !== undefined ? { table: data.table } : {}),
  }))
  .refine((data) => !data.table, {
    message: "Anti-Hallucination Hint: mysql_explain_analyze expects a query, not a table name.",
  })
  .refine((data) => data.query !== "", {
    message: "query (or sql alias) is required",
  })
  .refine((data) => {
    if (!data.query) return true;
    if (!/^\s*(SELECT|WITH)\b/i.test(data.query)) return false;
    try {
      validateSqlSafety(data.query, true);
      return true;
    } catch {
      return false;
    }
  }, {
    message: "Anti-Hallucination Hint: EXPLAIN ANALYZE actually executes the query and can mutate data. Only SELECT or WITH queries are permitted.",
  });

// --- SlowQuery (no table/query aliases — simple passthrough) ---
export const SlowQuerySchemaBase = z.object({
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Number of slow queries to return (max 100)"),
  minTime: z.union([z.number(), z.string().max(32)]).optional().describe("Minimum query time in seconds"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server slow queries."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server slow queries."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server slow queries."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server slow queries."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool returns overall server slow queries."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server slow queries."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server slow queries."),
}).strict();

export const SlowQuerySchema = z.object({
  limit: z
    .preprocess(coerceStrictInt, z.number().int().positive().max(100))
    .optional()
    .default(3)
    .describe("Number of slow queries to return"),
  minTime: z
    .preprocess(coerceStrictNumber, z.number().min(0).max(86400))
    .optional()
    .describe("Minimum query time in seconds"),
  query: z.string().max(100_000).optional(),
  sql: z.string().max(100_000).optional(),
  table: z.string().max(130).optional(),
  tableName: z.string().max(130).optional(),
  schema: z.string().max(64).optional(),
  database: z.string().max(64).optional(),
  db: z.string().max(64).optional(),
}).strict().refine((data) => !data.query && !data.sql && !data.table && !data.tableName && !data.schema && !data.database && !data.db, {
  message: "Anti-Hallucination Hint: mysql_slow_queries returns overall server slow queries. It does NOT accept a specific query, sql, table, tableName, schema, or database string.",
});

// --- QueryStats (no table/query aliases — simple passthrough) ---
export const QueryStatsSchemaBase = z.object({
  orderBy: z.enum(["total_time", "avg_time", "executions"]).optional().describe("Order results by metric"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of queries to return (max 100)"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server query stats. Use explain or explainAnalyze instead."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server query stats. Use explain or explainAnalyze instead."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server query stats."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server query stats."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool returns overall server query stats."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server query stats."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server query stats."),
}).strict();

export const QueryStatsSchema = z.object({
  orderBy: z
    .enum(["total_time", "avg_time", "executions"])
    .optional()
    .default("total_time")
    .describe("Order results by metric"),
  limit: z
    .preprocess(coerceStrictInt, z.number().int().positive().max(100))
    .optional()
    .default(3)
    .describe("Maximum number of queries to return"),
  query: z.string().max(100_000).optional(),
  sql: z.string().max(100_000).optional(),
  table: z.string().max(130).optional(),
  tableName: z.string().max(130).optional(),
  schema: z.string().max(64).optional(),
  database: z.string().max(64).optional(),
  db: z.string().max(64).optional(),
}).strict().refine((data) => !data.query && !data.sql && !data.table && !data.tableName && !data.schema && !data.database && !data.db, {
  message: "Anti-Hallucination Hint: mysql_query_stats returns overall server stats. It does NOT accept a specific query, sql, table, tableName, schema, or database string. Use explain or explainAnalyze to analyze a specific query.",
});

// --- IndexUsage ---
export const IndexUsageSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Filter by table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  tbl: z.string().max(130).optional().describe("Alias for table"),
  table_name: z.string().max(130).optional().describe("Alias for table"),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of indexes to return (max 100)"),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool only uses the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool only uses the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool only uses the current database."),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes index usage."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes index usage."),
  orderBy: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass an orderBy string. This tool orders by usage automatically."),
  sort: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a sort string. This tool orders by usage automatically."),
  sortBy: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a sortBy string. This tool orders by usage automatically."),
}).strict();

export const IndexUsageSchema = z
  .preprocess(
    preprocessTableParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      tbl: z.string().max(130).optional(),
      table_name: z.string().max(130).optional(),
      limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).optional().default(5),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      orderBy: z.string().max(64).optional(),
      sort: z.string().max(64).optional(),
      sortBy: z.string().max(64).optional(),
    })
    .strict()
    .refine((data) => !data.schema && !data.database && !data.db && !data.query && !data.sql && !data.orderBy && !data.sort && !data.sortBy, {
      message: "Anti-Hallucination Hint: mysql_index_usage operates on the current database and table. It does NOT accept a schema, database, db, query, sql, orderBy, sort, or sortBy string.",
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? data.tbl ?? data.table_name ?? "",
    limit: data.limit,
  }));

// --- BufferPoolStats ---
export const BufferPoolStatsSchemaBase = z.object({
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server buffer pool stats."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server buffer pool stats."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server buffer pool stats."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server buffer pool stats."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool returns overall server buffer pool stats."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server buffer pool stats."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server buffer pool stats."),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a limit. This tool returns all buffer pool stats."),
}).strict();

export const BufferPoolStatsSchema = z
  .object({
    query: z.string().max(100_000).optional(),
    sql: z.string().max(100_000).optional(),
    table: z.string().max(130).optional(),
    tableName: z.string().max(130).optional(),
    schema: z.string().max(64).optional(),
    database: z.string().max(64).optional(),
    db: z.string().max(64).optional(),
    limit: z.union([z.number(), z.string().max(16)]).optional(),
  })
  .strict()
  .refine((data) => data.query === undefined && data.sql === undefined && data.table === undefined && data.tableName === undefined && data.schema === undefined && data.database === undefined && data.db === undefined && data.limit === undefined, {
    message: "Anti-Hallucination Hint: mysql_buffer_pool_stats returns overall server stats. It does NOT accept a specific query, sql, table, tableName, schema, database, db, or limit string.",
  });

// --- ThreadStats ---
export const ThreadStatsSchemaBase = z.object({
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Maximum number of threads to return (default: 5, max: 100)"),
  maxThreads: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  threads: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for limit"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server thread stats."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server thread stats."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server thread stats."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server thread stats."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool returns overall server thread stats."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server thread stats."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool returns overall server thread stats."),
  status: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a status. This tool returns all active threads."),
  state: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a state. This tool returns all active threads."),
  user: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a user. This tool returns all active threads."),
}).strict();

export const ThreadStatsSchema = z
  .preprocess(
    (data: unknown) => {
      if (typeof data !== "object" || data === null) return data;
      const record = { ...toRecord(data) };
      const limitVal = record["limit"] ?? record["maxThreads"] ?? record["threads"];
      if (limitVal !== undefined) record["limit"] = limitVal;
      return record;
    },
    z.object({
      limit: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).optional().default(5),
      maxThreads: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).optional(),
      threads: z.preprocess(coerceStrictInt, z.number().int().positive().max(100)).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      status: z.string().max(64).optional(),
      state: z.string().max(64).optional(),
      user: z.string().max(64).optional(),
    })
    .strict()
    .refine((data) => data.query === undefined && data.sql === undefined && data.table === undefined && data.tableName === undefined && data.schema === undefined && data.database === undefined && data.db === undefined && data.status === undefined && data.state === undefined && data.user === undefined, {
      message: "Anti-Hallucination Hint: mysql_thread_stats returns overall server stats. It does NOT accept a specific query, sql, table, tableName, schema, database, db, status, state, or user.",
    }),
  )
  .transform((data) => ({
    limit: data.limit,
  }));

// --- TableStats ---
export const TableStatsSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  tbl: z.string().max(130).optional().describe("Alias for table"),
  table_name: z.string().max(130).optional().describe("Alias for table"),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool only uses the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool only uses the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool only uses the current database."),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes table stats."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes table stats."),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a limit. This tool returns stats for a single table."),
}).strict();

export const TableStatsSchema = z
  .preprocess(
    preprocessTableParams,
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      tbl: z.string().max(130).optional(),
      table_name: z.string().max(130).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      limit: z.union([z.number(), z.string().max(16)]).optional(),
    })
    .strict()
    .refine((data) => !data.schema && !data.database && !data.db && !data.query && !data.sql && data.limit === undefined, {
      message: "Anti-Hallucination Hint: mysql_table_stats operates on the current database and table. It does NOT accept a schema, database, db, query, sql, or limit.",
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? data.tbl ?? data.table_name ?? "",
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  });
