import { z } from "zod";

export const StatsRowNumberSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  orderBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to order by (Required)"),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  partitionBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to partition by"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});

export const StatsRankSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  orderBy: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Column(s) to order by (determines rank). Required."),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  partitionBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to partition by"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  method: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Rank function type (default: rank)"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  rankType: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for method"),
  rank_type: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for method"),
  type: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for method"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});

export const StatsLagLeadSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to get lag/lead value from (Required)"),
  col: z.string().optional().describe("Alias for column"),
  valueColumn: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  orderBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to order by (Required)"),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  direction: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("LAG (previous row) or LEAD (next row)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to look back/ahead (default: 1)"),
  defaultValue: z
    .union([z.string(), z.number(), z.boolean()])
    .optional()
    .describe("Default value if no row exists"),
  partitionBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to partition by"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  paginationOffset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});

export const StatsRunningTotalSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to sum (Required)"),
  col: z.string().optional().describe("Alias for column"),
  valueColumn: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  orderBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to order by (Required)"),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  partitionBy: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Reset running total for each partition"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});

export const StatsMovingAvgSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to average (Required)"),
  col: z.string().optional().describe("Alias for column"),
  valueColumn: z.string().optional().describe("Alias for column"),
  columnName: z.string().optional().describe("Alias for column"),
  fieldName: z.string().optional().describe("Alias for column"),
  c: z.string().optional().describe("Alias for column"),
  orderBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to order by (Required)"),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  windowSize: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows in the moving window"),
  window_size: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for windowSize"),
  size: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for windowSize"),
  period: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for windowSize"),
  partitionBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to partition by"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});

export const StatsNtileSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  table: z.string().optional().describe("Table name (Required). Anti-Hallucination Hint: Do not pass a full SQL query here."),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
  orderBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to order by (Required)"),
  order_by: z.string().optional().describe("Alias for orderBy"),
  sort: z.string().optional().describe("Alias for orderBy"),
  sortBy: z.string().optional().describe("Alias for orderBy"),
  buckets: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of buckets (e.g., 4 for quartiles)"),
  quantiles: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for buckets"),
  n: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Alias for buckets"),
  partitionBy: z.union([z.string(), z.array(z.string()), z.number()]).optional().describe("Column(s) to partition by"),
  partition_by: z.string().optional().describe("Alias for partitionBy"),
  groupBy: z.string().optional().describe("Alias for partitionBy"),
  group_by: z.string().optional().describe("Alias for partitionBy"),
  selectColumns: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Columns to include in result"),
  where: z.string().optional().describe("Filter condition. Anti-Hallucination Hint: Pass only the condition (e.g. 'amount > 100'), NOT a full SELECT query."),
  filter: z.string().optional().describe("Alias for where"),
  condition: z.string().optional().describe("Alias for where"),
  sql: z.string().optional().describe("Alias for where"),
  query: z.string().optional().describe("Alias for where"),
  limit: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Maximum rows to return (default: 10)"),
  offset: z
    .union([z.string(), z.array(z.string()), z.number()])
    .optional()
    .describe("Number of rows to skip (default: 0)"),
  asColumn: z.string().optional().describe("Alias for the output column"),
  as_column: z.string().optional().describe("Alias for asColumn"),
  alias: z.string().optional().describe("Alias for asColumn"),
});
