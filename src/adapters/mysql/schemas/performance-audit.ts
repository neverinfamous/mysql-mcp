import { z } from "zod";
import { preprocessTableParams } from "./preprocess-utils.js";
import { toRecord } from "../../../utils/type-guards.js";
import { coerceStrictInt, coerceStrictNumber } from "../../../utils/validators.js";

// =============================================================================
// Performance Audit & Anomaly Schemas
// =============================================================================

// --- IndexRecommendation ---

// Base schema for MCP visibility
export const IndexRecommendationSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table to analyze"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  queries: z.array(z.string().max(100_000)).max(20, "Maximum of 20 queries allowed").optional()
    .describe("SQL queries to analyze with EXPLAIN for composite index recommendations"),
  includeRedundant: z.boolean().optional()
    .describe("Detect redundant/duplicate indexes (default: true)"),
  includeUnindexed: z.boolean().optional()
    .describe("Flag large tables without secondary indexes (default: true)"),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query string. This tool expects an array of queries in the `queries` field."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a sql string. This tool expects an array of queries in the `queries` field."),
}).strict();

// Transformed schema for handler parsing
export const IndexRecommendationSchema = z
  .preprocess(
    (data: unknown) => {
      const processed = preprocessTableParams(data);
      if (typeof processed !== "object" || processed === null) return processed;
      const record = { ...toRecord(processed) };
      const schemaVal = record["schema"] ?? record["database"] ?? record["db"];
      const queryVal = record["query"] ?? record["sql"];
      if (schemaVal !== undefined) record["schema"] = schemaVal;
      if (queryVal !== undefined) record["query"] = queryVal;
      return record;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      queries: z.array(z.string().max(100_000)).max(20, "Maximum of 20 queries allowed").optional(),
      includeRedundant: z.boolean().optional(),
      includeUnindexed: z.boolean().optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
    }).strict().refine((data) => !data.schema && !data.database && !data.db, {
      message: "Anti-Hallucination Hint: mysql_index_recommendation executes against the current database. It does NOT accept a schema, database, or db string.",
    }).refine((data) => !data.query && !data.sql, {
      message: "Anti-Hallucination Hint: mysql_index_recommendation expects an array of queries in the `queries` field. It does NOT accept a single query or sql string.",
    })
  )
  .transform((data) => {
    const table = data.table ?? data.tableName ?? data.name;
    return {
      ...(table !== undefined ? { table } : {}),
      ...(data.queries !== undefined ? { queries: data.queries } : {}),
      ...(data.includeRedundant !== undefined
        ? { includeRedundant: data.includeRedundant }
        : {}),
      ...(data.includeUnindexed !== undefined
        ? { includeUnindexed: data.includeUnindexed }
        : {}),
    };
  })
  .refine(
    (data) => {
      if (data.queries) {
        return data.queries.every((q) =>
          /^\s*(?:EXPLAIN\s+(?:FORMAT=JSON\s+)?)?SELECT\b/i.test(q),
        );
      }
      return true;
    },
    { message: "Only SELECT queries are supported for EXPLAIN analysis" }
  )
  .refine(
    (data) => !data.queries || data.queries.length <= 20,
    { message: "Maximum of 20 queries can be analyzed at once" }
  );

// --- ForceIndex ---

// Base schema for MCP visibility
export const ForceIndexSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  tbl: z.string().max(130).optional().describe("Alias for table"),
  table_name: z.string().max(130).optional().describe("Alias for table"),
  query: z.string().max(100_000).optional().describe("Original query"),
  sql: z.string().max(100_000).optional().describe("Alias for query"),
  indexName: z.string().max(64).optional().describe("Index name to force"),
  index: z.string().max(64).optional().describe("Alias for index name"),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a schema name. This tool executes against the current database."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool executes against the current database."),
}).strict();

// Transformed schema for handler parsing
export const ForceIndexSchema = z
  .preprocess(
    (data: unknown) => {
      const newData =
        typeof data === "string"
          ? { table: data }
          : typeof data === "object" && data !== null
            ? { ...data }
            : {};
      return preprocessTableParams(newData);
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      tbl: z.string().max(130).optional(),
      table_name: z.string().max(130).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      indexName: z.string().max(64).optional(),
      index: z.string().max(64).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
    }).strict().refine((data) => !data.schema && !data.database && !data.db, {
      message: "Anti-Hallucination Hint: mysql_force_index executes against the current database. It does NOT accept a schema, database, or db string.",
    }),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? data.tbl ?? data.table_name ?? "",
    query: data.query ?? data.sql ?? "",
    indexName: data.indexName ?? data.index ?? "",
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.query !== "", {
    message: "query (or sql alias) is required",
  })
  .refine((data) => data.indexName !== "", {
    message: "indexName (or index alias) is required",
  });

// --- Anomaly Detection ---

export const DetectQueryAnomaliesSchemaBase = z.object({
  threshold: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe("Max/Avg variance multiplier threshold (default: 10.0)"),
  stdDevThreshold: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for threshold"),
  minCalls: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe("Minimum call count to filter noise (default: 50)"),
  minExecutions: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for minCalls"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server query anomalies."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool returns overall server query anomalies."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server query anomalies."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool returns overall server query anomalies."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific schema name. This tool analyzes global workload variance."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool analyzes global workload variance."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific database name. This tool analyzes global workload variance."),
}).strict();

export const DetectQueryAnomaliesSchema = z
  .preprocess(
    (data: unknown) => {
      if (typeof data !== "object" || data === null) return data;
      const record = toRecord(data);
      return {
        ...record,
        threshold: record["threshold"] ?? record["stdDevThreshold"],
        minCalls: record["minCalls"] ?? record["minExecutions"],
      };
    },
    z.object({
      threshold: z.preprocess(coerceStrictNumber, z.number().min(2).max(10000)).optional().default(10.0),
      stdDevThreshold: z.preprocess(coerceStrictNumber, z.number().min(2).max(10000)).optional(),
      minCalls: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100000)).optional().default(50),
      minExecutions: z.preprocess(coerceStrictInt, z.number().int().min(1).max(100000)).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      schema: z.string().max(64).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
    }).strict().refine((data) => !data.query && !data.sql && !data.table && !data.tableName && !data.schema && !data.database && !data.db, {
      message: "Anti-Hallucination Hint: mysql_detect_query_anomalies analyzes global workload variance. It does NOT accept a specific query, sql, table, tableName, schema, database, or db string.",
    }),
  )
  .transform((data) => ({
    threshold: data.threshold ?? data.stdDevThreshold ?? 10.0,
    minCalls: data.minCalls ?? data.minExecutions ?? 50,
  }));

export const DetectBloatRiskSchemaBase = z.object({
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Filter to a specific database schema"),
  table: z
    .string()
    .max(130)
    .optional()
    .describe("Filter to a specific table"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  db: z.string().max(64).optional().describe("Alias for schema"),
  minSizeMb: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe("Minimum table size in MB to include (default: 10)"),
  minSize: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for minSizeMb"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes tables, not queries."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a query or sql string. This tool analyzes tables, not queries."),
  limit: z.union([z.number(), z.string().max(16)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a limit. This tool returns the top 50 bloated tables automatically."),
  orderBy: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass orderBy. This tool orders by fragmentation automatically."),
  sort: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass sort. This tool orders by fragmentation automatically."),
  sortBy: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass sortBy. This tool orders by fragmentation automatically."),
}).strict();

export const DetectBloatRiskSchema = z
  .preprocess(
    (data: unknown) => {
      const processed = preprocessTableParams(data);
      if (typeof processed !== "object" || processed === null) return processed;
      const record = { ...toRecord(processed) };
      const schemaVal = record["schema"] ?? record["database"] ?? record["db"];
      const minSizeVal = record["minSizeMb"] ?? record["minSize"];
      if (schemaVal !== undefined) record["schema"] = schemaVal;
      if (minSizeVal !== undefined) record["minSizeMb"] = minSizeVal;
      return record;
    },
    z.object({
      schema: z.string().max(64).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      minSizeMb: z.preprocess(coerceStrictNumber, z.number().min(0).max(1_000_000)).optional().default(10),
      minSize: z.preprocess(coerceStrictNumber, z.number().min(0).max(1_000_000)).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      limit: z.union([z.number(), z.string().max(16)]).optional(),
      orderBy: z.string().max(64).optional(),
      sort: z.string().max(64).optional(),
      sortBy: z.string().max(64).optional(),
    }).strict().refine((data) => !data.query && !data.sql && data.limit === undefined && !data.orderBy && !data.sort && !data.sortBy, {
      message: "Anti-Hallucination Hint: mysql_detect_bloat_risk analyzes tables, not queries. Do NOT pass a query, sql, limit, orderBy, sort, or sortBy.",
    }),
  )
  .transform((data) => {
    const table = data.table ?? data.tableName ?? data.name;
    return {
      ...(data.schema !== undefined ? { schema: data.schema } : {}),
      ...(table !== undefined ? { table } : {}),
      minSizeMb: data.minSizeMb,
    };
  });

export const DetectConnectionSpikeSchemaBase = z.object({
  warningPercent: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe("Percentage threshold for flagging concentration (default: 70)"),
  windowMinutes: z
    .union([z.number(), z.string().max(16)])
    .optional()
    .describe("Idle time window in minutes to flag connections (default: 5)"),
  warning_percent: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for warningPercent"),
  window_minutes: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for windowMinutes"),
  window: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for windowMinutes"),
  time: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for windowMinutes"),
  duration: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for windowMinutes"),
  thresholdPercent: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for warningPercent"),
  threshold: z.union([z.number(), z.string().max(16)]).optional().describe("Alias for warningPercent"),
  query: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool analyzes global connections."),
  sql: z.string().max(100_000).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific query or sql string. This tool analyzes global connections."),
  table: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool analyzes global connections."),
  tableName: z.string().max(130).optional().describe("Anti-Hallucination Hint: Do NOT pass a specific table name. This tool analyzes global connections."),
  database: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool analyzes global connections."),
  db: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a database name. This tool analyzes global connections."),
  schema: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a schema name. This tool analyzes global connections."),
  user: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a user name. This tool analyzes global connections."),
  username: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass a username. This tool analyzes global connections."),
  host: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass a host. This tool analyzes global connections."),
  client: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass a client. This tool analyzes global connections."),
  clientHost: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass a clientHost. This tool analyzes global connections."),
  ip: z.string().max(64).optional().describe("Anti-Hallucination Hint: Do NOT pass an ip. This tool analyzes global connections."),
  address: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass an address. This tool analyzes global connections."),
  id: z.union([z.number(), z.string().max(32)]).optional().describe("Anti-Hallucination Hint: Do NOT pass an id. This tool analyzes global connections."),
  processId: z.union([z.number(), z.string().max(32)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a processId. This tool analyzes global connections."),
  threadId: z.union([z.number(), z.string().max(32)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a threadId. This tool analyzes global connections."),
  connectionId: z.union([z.number(), z.string().max(32)]).optional().describe("Anti-Hallucination Hint: Do NOT pass a connectionId. This tool analyzes global connections."),
}).strict();

export const DetectConnectionSpikeSchema = z
  .preprocess(
    (data: unknown) => {
      if (typeof data !== "object" || data === null) return data;
      const record = { ...toRecord(data) };
      const warningPercentVal =
        record["warningPercent"] ??
        record["warning_percent"] ??
        record["thresholdPercent"] ??
        record["threshold"];
      const windowMinutesVal =
        record["windowMinutes"] ??
        record["window_minutes"] ??
        record["window"] ??
        record["time"] ??
        record["duration"];
      if (warningPercentVal !== undefined) {
        record["warningPercent"] = warningPercentVal;
      }
      if (windowMinutesVal !== undefined) {
        record["windowMinutes"] = windowMinutesVal;
      }
      return record;
    },
    z.object({
      warningPercent: z.preprocess(coerceStrictNumber, z.number().min(0).max(100)).optional().default(70),
      windowMinutes: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1440)).optional().default(5),
      warning_percent: z.preprocess(coerceStrictNumber, z.number().min(0).max(100)).optional(),
      window_minutes: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1440)).optional(),
      window: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1440)).optional(),
      time: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1440)).optional(),
      duration: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1440)).optional(),
      thresholdPercent: z.preprocess(coerceStrictNumber, z.number().min(0).max(100)).optional(),
      threshold: z.preprocess(coerceStrictNumber, z.number().min(0).max(100)).optional(),
      query: z.string().max(100_000).optional(),
      sql: z.string().max(100_000).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      db: z.string().max(64).optional(),
      schema: z.string().max(64).optional(),
      user: z.string().max(64).optional(),
      username: z.string().max(64).optional(),
      host: z.string().max(255).optional(),
      client: z.string().max(255).optional(),
      clientHost: z.string().max(255).optional(),
      ip: z.string().max(64).optional(),
      address: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass an address. This tool analyzes global connections."),
      id: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass an id. This tool analyzes global connections."),
      processId: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a processId. This tool analyzes global connections."),
      threadId: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a threadId. This tool analyzes global connections."),
      connectionId: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a connectionId. This tool analyzes global connections."),
      connection_id: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a connection_id. This tool analyzes global connections."),
      process_id: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a process_id. This tool analyzes global connections."),
      thread_id: z.preprocess(coerceStrictInt, z.number().int().max(2_147_483_647)).optional().describe("Anti-Hallucination Hint: Do NOT pass a thread_id. This tool analyzes global connections."),
      client_host: z.string().max(255).optional().describe("Anti-Hallucination Hint: Do NOT pass a client_host. This tool analyzes global connections."),
    }).strict().refine((data) => !data.query && !data.sql && !data.table && !data.tableName && !data.database && !data.db && !data.schema && !data.user && !data.username && !data.host && !data.client && !data.clientHost && !data.client_host && !data.ip && !data.address && data.id === undefined && data.processId === undefined && data.threadId === undefined && data.connectionId === undefined && data.connection_id === undefined && data.process_id === undefined && data.thread_id === undefined, {
      message: "Anti-Hallucination Hint: mysql_detect_connection_spike analyzes global connection pool patterns. It does NOT accept a specific query, sql, table, database, schema, user, host, client, or connection id.",
    }),
  )
  .transform((data) => ({
    warningPercent: data.warningPercent,
    windowMinutes: data.windowMinutes,
  }));
