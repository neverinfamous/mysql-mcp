import { z } from "zod";
import { BaseOutputSchema } from "../output-schemas.js";
import { parseQualifiedTable } from "../../../../utils/validators.js";

function parseStrictInt(val: unknown): unknown {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) ? val : NaN;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  return val;
}

/**
 * mysql_dependency_graph input
 */
export const DependencyGraphSchemaBase = z.object({
  schema: z.string().optional().describe("Schema to analyze (REQUIRED)"),
  database: z.string().optional().describe("Alias for schema"),
  db: z.string().optional().describe("Alias for schema"),
  includeRowCounts: z
    .boolean()
    .optional()
    .describe("Include estimated row counts (default: true)"),
  compact: z
    .boolean()
    .optional()
    .describe("Omit detailed metadata to reduce payload size (default: false)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum tables to include in graph (default: 100, max: 500)"),
  maxDepth: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum depth for traversal (default: no limit)"),
  table: z.string().optional().describe("Table to filter dependencies for"),
  tables: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      "Alias for table. Anti-Hallucination: This tool only supports filtering by a single table at a time.",
    ),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
});

export const DependencyGraphSchema = z
  .object({
    schema: z.string().default(""),
    database: z.string().optional(),
    db: z.string().optional(),
    table: z.string().optional(),
    tables: z.union([z.string(), z.array(z.string())]).optional(),
    tableName: z.string().optional(),
    name: z.string().optional(),
    includeRowCounts: z.preprocess((val) => {
      if (typeof val === "string") return val.toLowerCase() === "true";
      return val;
    }, z.boolean().optional()),
    compact: z.preprocess((val) => {
      if (typeof val === "string") return val.toLowerCase() === "true";
      return val;
    }, z.boolean().optional()),
    limit: z.preprocess(
      parseStrictInt,
      z.number().int().min(1).max(500).optional().default(100),
    ),
    maxDepth: z.preprocess(parseStrictInt, z.number().int().min(0).optional()),
  })
  .transform((val) => {
    if (val.database && !val.schema) val.schema = val.database;
    if (val.db && !val.schema) val.schema = val.db;

    let targetTable = val.table ?? val.tableName ?? val.name;
    if (targetTable === undefined && val.tables !== undefined) {
      targetTable = Array.isArray(val.tables) ? val.tables[0] : val.tables;
    }
    if (targetTable !== undefined) val.table = targetTable;

    if (
      typeof val.table === "string" &&
      val.table.includes(".") &&
      !val.schema
    ) {
      const parsed = parseQualifiedTable(val.table);
      if (parsed.schema !== undefined) {
        val.schema = parsed.schema;
        val.table = parsed.table;
      }
    }
    return val;
  })
  .refine((val) => val.schema !== undefined && val.schema.trim().length > 0, {
    message: "schema parameter is required (e.g., { schema: 'my_database' })",
    path: ["schema"],
  })
  .refine((val) => !(Array.isArray(val.tables) && val.tables.length > 1), {
    message:
      "This tool only supports filtering by a single table at a time. Do not pass an array of multiple tables.",
    path: ["tables"],
  });

/**
 * mysql_topological_sort input
 */
export const TopologicalSortSchemaBase = z.object({
  schema: z.string().optional().describe("Schema to analyze (REQUIRED)"),
  database: z.string().optional().describe("Alias for schema"),
  db: z.string().optional().describe("Alias for schema"),
  direction: z
    .string()
    .optional()
    .describe(
      "Sort direction: 'create' = dependencies first, 'drop' = dependents first (default: create)",
    ),
  table: z
    .string()
    .optional()
    .describe(
      "Anti-Hallucination: Topological sort operates on the entire schema. Do not provide a table.",
    ),
  tables: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe(
      "Anti-Hallucination: Topological sort operates on the entire schema. Do not provide a list of tables.",
    ),
});

export const TopologicalSortSchema = z
  .object({
    schema: z.string().optional(),
    database: z.string().optional(),
    db: z.string().optional(),
    direction: z.preprocess((val) => {
      if (typeof val === "string") return val.toLowerCase();
      return val;
    }, z.enum(["create", "drop"]).optional()),
    table: z.unknown().optional(),
    tables: z.unknown().optional(),
  })
  .transform((val) => {
    if (val.database && !val.schema) val.schema = val.database;
    if (val.db && !val.schema) val.schema = val.db;
    return val;
  })
  .refine((val) => val.schema !== undefined && val.schema.trim().length > 0, {
    message: "schema parameter is required (e.g., { schema: 'my_database' })",
    path: ["schema"],
  })
  .refine((val) => val.table === undefined && val.tables === undefined, {
    message:
      "Topological sort operates on the entire schema. Do not provide a table parameter.",
    path: ["table"],
  });

/**
 * mysql_cascade_simulator input
 */
export const CascadeSimulatorSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name to simulate deletion from (supports schema.table)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  db: z.string().optional().describe("Alias for schema"),
  operation: z
    .string()
    .optional()
    .describe("Operation to simulate (default: DELETE)"),
  action: z.string().optional().describe("Alias for operation"),
  where: z
    .string()
    .optional()
    .describe(
      "Anti-Hallucination: Cascade simulator operates on the schema level. Do not provide a WHERE clause.",
    ),
  condition: z
    .string()
    .optional()
    .describe(
      "Anti-Hallucination: Cascade simulator operates on the schema level. Do not provide a condition.",
    ),
});

const CascadeSimulatorInnerSchema = z.object({
  table: z.string().default(""),
  tableName: z.string().optional(),
  name: z.string().optional(),
  schema: z.string().optional(),
  database: z.string().optional(),
  db: z.string().optional(),
  operation: z.preprocess((val) => {
    if (typeof val === "string") return val.toUpperCase();
    return val;
  }, z.enum(["DELETE", "DROP", "TRUNCATE"]).optional()),
  action: z.preprocess((val) => {
    if (typeof val === "string") return val.toUpperCase();
    return val;
  }, z.enum(["DELETE", "DROP", "TRUNCATE"]).optional()),
  where: z.unknown().optional(),
  condition: z.unknown().optional(),
});

export const CascadeSimulatorSchema = z
  .preprocess((input: unknown) => {
    if (typeof input === "string") return { table: input };
    return input;
  }, CascadeSimulatorInnerSchema)
  .transform((val) => {
    if (val.database && !val.schema) val.schema = val.database;
    if (val.db && !val.schema) val.schema = val.db;
    if (val.tableName && !val.table) val.table = val.tableName;
    if (val.name && !val.table) val.table = val.name;

    if (
      typeof val.table === "string" &&
      val.table.includes(".") &&
      !val.schema
    ) {
      const parsed = parseQualifiedTable(val.table);
      if (parsed.schema !== undefined) {
        val.schema = parsed.schema;
        val.table = parsed.table;
      }
    }
    if (val.action && !val.operation) val.operation = val.action;
    return val;
  })
  .refine((val) => val.table !== undefined && val.table.trim().length > 0, {
    message: "table parameter is required",
    path: ["table"],
  })
  .refine((val) => val.where === undefined && val.condition === undefined, {
    message:
      "Cascade simulator operates on the schema level to trace foreign key paths. Do not provide a WHERE clause or condition.",
    path: ["where"],
  });

export const DependencyGraphOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      nodes: z.array(z.record(z.string(), z.unknown())).optional(),
      edges: z.array(z.record(z.string(), z.unknown())).optional(),
      circularDependencies: z.array(z.array(z.string())).optional(),
      stats: z.record(z.string(), z.unknown()),
      hint: z.string().optional(),
    })
    .optional(),
});

export const TopologicalSortOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      order: z.array(z.record(z.string(), z.unknown())).optional(),
      direction: z.string(),
      hasCycles: z.boolean(),
    })
    .optional(),
});

export const CascadeSimulatorOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      sourceTable: z.string(),
      operation: z.string(),
      affectedTables: z.array(z.record(z.string(), z.unknown())).optional(),
      severity: z.string(),
      stats: z.record(z.string(), z.unknown()),
    })
    .optional(),
});
