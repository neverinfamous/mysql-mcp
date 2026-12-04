import { z } from "zod";
import { BaseOutputSchema } from "./output-schemas.js";
import { preprocessVectorParams } from "./preprocess-utils.js";

/**
 * Common schema fragments
 */

const tableAliasesBase = {
  table: z.string().optional().describe("Target table name (Note: Pass table, not tableName)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  tbl: z.string().optional().describe("Alias for table"),
  table_name: z.string().optional().describe("Alias for table"),
};

const columnAliasesBase = {
  column: z.string().optional().describe("Vector column name"),
  vectorColumn: z.string().optional().describe("Alias for column"),
  col: z.string().optional().describe("Alias for column"),
};

const idAliasesBase = {
  id: z.union([z.string(), z.number()]).optional().describe("Row identifier (primary key value)"),
  rowId: z.union([z.string(), z.number()]).optional().describe("Alias for id"),
  recordId: z.union([z.string(), z.number()]).optional().describe("Alias for id"),
};

const idColumnAliasesBase = {
  idColumn: z.string().optional().describe("Primary key column name (default: 'id')"),
  idCol: z.string().optional().describe("Alias for idColumn"),
  primaryKey: z.string().optional().describe("Alias for idColumn"),
};

const vectorAliasesBase = {
  vector: z.array(z.number()).optional().describe("Vector embedding as an array of numbers"),
  queryVector: z.array(z.number()).optional().describe("Alias for vector"),
  query: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for vector"),
  sql: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for vector"),
  search: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for vector"),
};

const queryVectorAliasesBase = {
  queryVector: z.array(z.number()).optional().describe("Query vector as an array of numbers (Note: Pass queryVector, not sql or query)"),
  vector: z.array(z.number()).optional().describe("Alias for queryVector"),
  query: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for queryVector"),
  sql: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for queryVector"),
  search: z.union([z.string(), z.array(z.number())]).optional().describe("Alias for queryVector"),
};

const distanceAliasesBase = {
  maxDistance: z.number().optional().describe("Maximum distance threshold"),
  distance: z.number().optional().describe("Alias for maxDistance"),
  radius: z.number().optional().describe("Alias for maxDistance"),
};

const metricParamBase = z
  .string()
  .optional()
  .describe("Distance metric: 'COSINE', 'EUCLIDEAN', or 'DOT' (default: 'COSINE')");
const filterParamBase = z
  .string()
  .optional()
  .describe("Optional SQL WHERE clause fragment to filter results (e.g., 'status = \"active\"')");

const tableParam = z.string().min(1, "Table name cannot be empty").describe("Target table name (Note: Pass table, not tableName)");
const columnParam = z.string().min(1, "Column name cannot be empty").optional().describe("Vector column name (optional if table has only one)");
const idParam = z.union([z.string(), z.number()]).describe("Row identifier (primary key value)");
const idColumnParam = z
  .string()
  .min(1, "ID column name cannot be empty")
  .optional()
  .default("id")
  .describe("Primary key column name (default: 'id')");
const metricParam = z
  .enum(["COSINE", "EUCLIDEAN", "DOT"])
  .optional()
  .default("COSINE")
  .describe("Distance metric: 'COSINE', 'EUCLIDEAN', or 'DOT' (default: 'COSINE')");
const filterParam = z
  .string()
  .optional()
  .describe("Optional SQL WHERE clause fragment to filter results");

/**
 * Storage Tools
 */

export const VectorStoreSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
  ...idAliasesBase,
  ...vectorAliasesBase,
  ...idColumnAliasesBase,
});

export const VectorStoreSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: columnParam,
  id: idParam,
  vector: z.array(z.number()).min(1, "Vector cannot be empty").max(16383, "Maximum vector dimensions is 16383").describe("Vector embedding as an array of numbers"),
  idColumn: idColumnParam,
})
  );

export const VectorBatchStoreSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
  items: z.array(z.object({ 
    id: z.union([z.string(), z.number()]).optional(), 
    rowId: z.union([z.string(), z.number()]).optional(),
    recordId: z.union([z.string(), z.number()]).optional(),
    vector: z.array(z.number()).optional(),
    queryVector: z.array(z.number()).optional(),
    query: z.union([z.string(), z.array(z.number())]).optional(),
    sql: z.union([z.string(), z.array(z.number())]).optional(),
    search: z.union([z.string(), z.array(z.number())]).optional(),
  })).optional().describe("Array of objects with 'id' and 'vector' fields (aliases supported)"),
  ...idColumnAliasesBase,
});

export const VectorBatchStoreSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: columnParam,
  items: z.array(z.object({
    id: idParam,
    vector: z.array(z.number()).min(1, "Vector cannot be empty").max(16383, "Maximum vector dimensions is 16383")
  })).min(1, "Items array cannot be empty").max(1000, "Maximum batch size is 1000").describe("Array of objects with 'id' and 'vector' fields"),
  idColumn: idColumnParam,
})
  );

export const VectorDeleteSchemaBase = z.object({
  ...tableAliasesBase,
  ...idAliasesBase,
  ...idColumnAliasesBase,
});

export const VectorDeleteSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  id: idParam,
  idColumn: idColumnParam,
})
  );

export const VectorGetSchemaBase = z.object({
  ...tableAliasesBase,
  ...idAliasesBase,
  ...columnAliasesBase,
  ...idColumnAliasesBase,
});

export const VectorGetSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  id: idParam,
  column: z.string().min(1).optional().describe("Specific vector column to return"),
  idColumn: idColumnParam,
})
  );

/**
 * Search Tools
 */

export const VectorSearchSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
  ...queryVectorAliasesBase,
  k: z.number().optional().describe("Number of nearest neighbors to return (default: 10)"),
  limit: z.number().optional().describe("Alias for k"),
  metric: metricParamBase,
  filter: filterParamBase,
  select: z.array(z.string()).optional().describe("Array of additional column names to return alongside the distance score"),
});

export const VectorSearchSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: z.string().min(1).optional().describe("Vector column name (optional if table has only one)"),
  queryVector: z.array(z.number()).min(1, "Query vector cannot be empty").max(16383, "Maximum vector dimensions is 16383"),
  k: z.number().int().positive().max(1000).optional().default(10),
  metric: metricParam,
  filter: filterParam,
  select: z.array(z.string().min(1)).max(100).optional(),
})
  );

export const VectorRangeSearchSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
  ...queryVectorAliasesBase,
  ...distanceAliasesBase,
  metric: metricParamBase,
  limit: z.number().optional().describe("Maximum number of results to return (default: 50)"),
  k: z.number().optional().describe("Alias for limit"),
  filter: filterParamBase,
  select: z.array(z.string()).optional().describe("Array of additional column names to return alongside the distance score"),
});

export const VectorRangeSearchSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: z.string().min(1).optional().describe("Vector column name (optional if table has only one)"),
  queryVector: z.array(z.number()).min(1, "Query vector cannot be empty").max(16383, "Maximum vector dimensions is 16383"),
  maxDistance: z.number().nonnegative("Distance threshold must be non-negative"),
  metric: metricParam,
  limit: z.number().int().positive().max(1000).optional().default(50),
  filter: filterParam,
  select: z.array(z.string().min(1)).max(100).optional(),
})
  );

export const VectorHybridSearchSchemaBase = z.object({
  ...tableAliasesBase,
  vectorColumn: z.string().optional().describe("Name of the vector column"),
  column: z.string().optional().describe("Alias for vectorColumn"),
  col: z.string().optional().describe("Alias for vectorColumn"),
  textColumn: z.string().optional().describe("Name of the fulltext-indexed column"),
  ...queryVectorAliasesBase,
  queryText: z.string().optional().describe("Natural language search query (Note: Pass queryText, not sql)"),
  k: z.number().optional().describe("Number of fused results to return (default: 10)"),
  limit: z.number().optional().describe("Alias for k"),
  metric: metricParamBase,
  rrfK: z.number().optional().describe("RRF smoothing constant (default: 60). Lower = more weight to top ranks"),
  vectorWeight: z.number().optional().describe("Weight for vector score in RRF (0.0 to 1.0, default: 0.5)"),
  textWeight: z.number().optional().describe("Weight for text score in RRF (0.0 to 1.0, default: 0.5)"),
  select: z.array(z.string()).optional().describe("Array of column names to return alongside scores"),
  filter: z.string().optional().describe("Optional SQL WHERE clause fragment to pre-filter results"),
});

export const VectorHybridSearchSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  vectorColumn: z.string().min(1).optional().describe("Vector column name (optional if table has only one)"),
  textColumn: z.string().min(1, "Text column name cannot be empty"),
  queryVector: z.array(z.number()).min(1, "Query vector cannot be empty").max(16383, "Maximum vector dimensions is 16383").optional(),
  queryText: z.string().optional(),
  k: z.number().int().positive().max(1000).optional().default(10),
  metric: metricParam,
  rrfK: z.number().int().min(1).max(1000).optional().default(60),
  vectorWeight: z.number().min(0).max(1).optional().default(0.5),
  textWeight: z.number().min(0).max(1).optional().default(0.5),
  select: z.array(z.string().min(1)).max(100).optional(),
  filter: filterParam,
})
  )
  .refine(data => data.queryVector !== undefined || data.queryText !== undefined, {
  message: "At least one of queryVector or queryText must be provided",
  path: ["queryVector"],
});

/**
 * Management Tools
 */

export const VectorInfoSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
});

export const VectorInfoSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: z.string().min(1).optional(),
})
  );

export const VectorCreateIndexSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
});

export const VectorCreateIndexSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: z.string().min(1).optional().describe("Vector column name (optional if table has only one)"),
})
  );

export const VectorOptimizeSchemaBase = z.object({
  ...tableAliasesBase,
});

export const VectorOptimizeSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
})
  );

export const VectorStatsSchemaBase = z.object({
  ...tableAliasesBase,
  ...columnAliasesBase,
});

export const VectorStatsSchema = z
  .preprocess(
    preprocessVectorParams,
    z.object({
  table: tableParam,
  column: z.string().min(1).optional().describe("Vector column name (optional if table has only one)"),
})
  );

// =============================================================================
// Output Schemas
// =============================================================================

export const VectorStoreOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    stored: z.boolean(),
    table: z.string(),
    id: z.unknown(),
    affectedRows: z.number().optional(),
  }).loose().optional(),
});

export const VectorBatchStoreOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    stored: z.boolean(),
    table: z.string(),
    count: z.number(),
    affectedRows: z.number().optional(),
  }).loose().optional(),
});

export const VectorDeleteOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    deleted: z.boolean(),
    table: z.string(),
    id: z.unknown(),
  }).loose().optional(),
});

export const VectorGetOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    exists: z.boolean(),
    table: z.string(),
    column: z.string().optional(),
    id: z.unknown(),
    vector: z.array(z.number()).nullable().optional(),
  }).loose().optional(),
});

export const VectorSearchOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    metric: z.string(),
    results: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
  }).loose().optional(),
});

export const VectorRangeSearchOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    metric: z.string(),
    maxDistance: z.number(),
    results: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
  }).loose().optional(),
});

export const VectorHybridSearchOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    results: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
    weights: z.object({
      vector: z.number(),
      text: z.number(),
    }),
  }).loose().optional(),
});

export const VectorInfoOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    columns: z.array(
      z.object({
        name: z.string(),
        dimensions: z.number().nullable(),
        isNullable: z.boolean(),
        default: z.unknown(),
      })
    ),
  }).loose().optional(),
});

export const VectorCreateIndexOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    created: z.boolean(),
    table: z.string(),
    column: z.string(),
    indexName: z.string(),
  }).loose().optional(),
});

export const VectorOptimizeOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    optimized: z.boolean(),
    table: z.string(),
    result: z.array(z.record(z.string(), z.unknown())).optional(),
  }).loose().optional(),
});

export const VectorStatsOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    column: z.string(),
    totalRows: z.number(),
    stats: z.object({
      nonNullCount: z.number(),
      nullCount: z.number(),
      dimensions: z.object({
        consistent: z.boolean(),
        min: z.number(),
        max: z.number(),
      }),
    }).nullable(),
  }).loose().optional(),
});
