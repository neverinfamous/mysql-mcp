import { z } from "zod";
import { BaseOutputSchema } from "./output-schemas.js";
import { coerceStrictInt } from "../../../utils/validators.js";

// =============================================================================
// Input Schemas
// =============================================================================

export const EventCreateSchemaBase = z.object({
  name: z.string().max(64).optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().max(64).optional().describe("Alias for name"),
  event: z.string().max(64).optional().describe("Alias for name"),
  schedule: z.string().max(256).optional().describe("Event schedule string (e.g., 'EVERY 1 DAY'). Note: Can also use interval."),
  interval: z.string().max(256).optional().describe("Alias for schedule"),
  body: z.string().max(100_000).optional().describe("SQL statement(s) to execute. Note: Can also use sql or query."),
  sql: z.string().max(100_000).optional().describe("Alias for body"),
  query: z.string().max(100_000).optional().describe("Alias for body"),
  onCompletion: z
    .enum(["PRESERVE", "NOT PRESERVE"])
    .optional()
    .default("NOT PRESERVE")
    .describe("What to do after event completes"),
  status: z
    .enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"])
    .optional()
    .default("ENABLE")
    .describe("Event status"),
  comment: z.string().max(2048).optional().describe("Event comment"),
  ifNotExists: z.boolean().optional().default(false).describe("Add IF NOT EXISTS clause"),
}).strict();

export const EventCreateSchema = z.object({
  name: z.string().max(64).optional(),
  eventName: z.string().max(64).optional(),
  event: z.string().max(64).optional(),
  schedule: z.string().max(256).optional(),
  interval: z.string().max(256).optional(),
  body: z.string().max(100_000).optional(),
  sql: z.string().max(100_000).optional(),
  query: z.string().max(100_000).optional(),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).default("NOT PRESERVE"),
  status: z.enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"]).default("ENABLE"),
  comment: z.string().max(2048).optional(),
  ifNotExists: z.boolean().default(false),
}).strict().transform(data => ({
  name: data.name ?? data.eventName ?? data.event ?? "",
  schedule: data.schedule ?? data.interval ?? "",
  body: data.body ?? data.sql ?? data.query ?? "",
  onCompletion: data.onCompletion,
  status: data.status,
  ...(data.comment !== undefined ? { comment: data.comment } : {}),
  ifNotExists: data.ifNotExists,
})).refine(data => data.name !== "", { message: "name (or eventName alias) is required" })
  .refine(data => data.schedule !== "", { message: "schedule is required" })
  .refine(data => data.body !== "", { message: "body is required" });


export const EventAlterSchemaBase = z.object({
  name: z.string().max(64).optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().max(64).optional().describe("Alias for name"),
  event: z.string().max(64).optional().describe("Alias for name"),
  newName: z.string().max(64).optional().describe("New event name (for rename)"),
  schedule: z.string().max(256).optional().describe("New schedule configuration. Note: Can also use interval."),
  interval: z.string().max(256).optional().describe("Alias for schedule"),
  body: z.string().max(100_000).optional().describe("New SQL statement(s). Note: Can also use sql or query."),
  sql: z.string().max(100_000).optional().describe("Alias for body"),
  query: z.string().max(100_000).optional().describe("Alias for body"),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).optional(),
  status: z
    .enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"])
    .optional()
    .describe("Event status"),
  comment: z.string().max(2048).optional(),
}).strict();

export const EventAlterSchema = z.object({
  name: z.string().max(64).optional(),
  eventName: z.string().max(64).optional(),
  event: z.string().max(64).optional(),
  newName: z.string().max(64).optional(),
  schedule: z.string().max(256).optional(),
  interval: z.string().max(256).optional(),
  body: z.string().max(100_000).optional(),
  sql: z.string().max(100_000).optional(),
  query: z.string().max(100_000).optional(),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).optional(),
  status: z.enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"]).optional(),
  comment: z.string().max(2048).optional(),
}).strict().transform(data => {
  const schedule = data.schedule ?? data.interval;
  const body = data.body ?? data.sql ?? data.query;
  return {
    name: data.name ?? data.eventName ?? data.event ?? "",
    ...(data.newName !== undefined ? { newName: data.newName } : {}),
    ...(schedule !== undefined ? { schedule } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(data.onCompletion !== undefined ? { onCompletion: data.onCompletion } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
    ...(data.comment !== undefined ? { comment: data.comment } : {}),
  };
}).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


export const EventDropSchemaBase = z.object({
  name: z.string().max(64).optional().describe("Event name to drop. Note: Do not use eventName."),
  eventName: z.string().max(64).optional().describe("Alias for name"),
  event: z.string().max(64).optional().describe("Alias for name"),
  schema: z.string().max(64).optional().describe("Schema name (defaults to current database)"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  ifExists: z.boolean().optional().default(false).describe("Add IF EXISTS clause"),
}).strict();

export const EventDropSchema = z.object({
  name: z.string().max(64).optional(),
  eventName: z.string().max(64).optional(),
  event: z.string().max(64).optional(),
  schema: z.string().max(64).optional(),
  schemaName: z.string().max(64).optional(),
  database: z.string().max(64).optional(),
  ifExists: z.boolean().default(false),
}).strict().transform(data => {
  const rawSchema = data.schema ?? data.schemaName ?? data.database;
  const schema = rawSchema === "" ? undefined : rawSchema;
  return {
    name: data.name ?? data.eventName ?? data.event ?? "",
    ...(schema !== undefined ? { schema } : {}),
    ifExists: data.ifExists,
  };
}).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


export const EventListSchemaBase = z.object({
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  pattern: z.string().max(256).optional().describe("Pattern to filter event names by (LIKE). Note: Can also use name."),
  name: z.string().max(256).optional().describe("Alias for pattern"),
  eventName: z.string().max(256).optional().describe("Alias for pattern"),
  event: z.string().max(256).optional().describe("Alias for pattern"),
  status: z
    .enum(["ENABLED", "DISABLED", "SLAVESIDE_DISABLED", "REPLICA_SIDE_DISABLED"])
    .optional()
    .describe("Filter by status"),
  limit: z
    .union([z.number().int().min(1).max(1000), z.string().max(16)])
    .optional()
    .default(50)
    .describe("Maximum number of results to return"),
  offset: z
    .union([
      z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      z.string().max(32),
    ])
    .optional()
    .default(0)
    .describe("Number of results to skip"),
}).strict();

export const EventListSchema = z.object({
  schema: z.string().max(64).optional(),
  schemaName: z.string().max(64).optional(),
  database: z.string().max(64).optional(),
  pattern: z.string().max(256).optional(),
  name: z.string().max(256).optional(),
  eventName: z.string().max(256).optional(),
  event: z.string().max(256).optional(),
  status: z.enum(["ENABLED", "DISABLED", "SLAVESIDE_DISABLED", "REPLICA_SIDE_DISABLED"]).optional(),
  limit: z.preprocess(coerceStrictInt, z.number().int().min(1).max(1000).default(50)),
  offset: z.preprocess(
    coerceStrictInt,
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  ),
}).strict().transform(data => {
  const rawSchema = data.schema ?? data.schemaName ?? data.database;
  const schema = rawSchema === "" ? undefined : rawSchema;
  const pattern = data.pattern ?? data.name ?? data.eventName ?? data.event;
  return {
    ...(schema !== undefined ? { schema } : {}),
    ...(pattern !== undefined ? { pattern } : {}),
    ...(data.status !== undefined ? { status: data.status } : {}),
    limit: data.limit,
    offset: data.offset,
  };
});


export const EventStatusSchemaBase = z.object({
  name: z.string().max(64).optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().max(64).optional().describe("Alias for name"),
  event: z.string().max(64).optional().describe("Alias for name"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  schemaName: z.string().max(64).optional().describe("Alias for schema"),
  database: z.string().max(64).optional().describe("Alias for schema"),
}).strict();

export const EventStatusSchema = z.object({
  name: z.string().max(64).optional(),
  eventName: z.string().max(64).optional(),
  event: z.string().max(64).optional(),
  schema: z.string().max(64).optional(),
  schemaName: z.string().max(64).optional(),
  database: z.string().max(64).optional(),
}).strict().transform(data => {
  const rawSchema = data.schema ?? data.schemaName ?? data.database;
  const schema = rawSchema === "" ? undefined : rawSchema;
  return {
    name: data.name ?? data.eventName ?? data.event ?? "",
    ...(schema !== undefined ? { schema } : {}),
  };
}).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


export const SchedulerStatusSchemaBase = z.object({}).strict();

export const SchedulerStatusSchema = z.object({}).strict().transform(() => ({}));

// =============================================================================
// Output Schemas
// =============================================================================

export const EventCreateOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    eventName: z.string(),
    skipped: z.boolean().optional(),
    reason: z.string().optional(),
  }).optional()
});

export const EventAlterOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    eventName: z.string(),
  }).optional()
});

export const EventDropOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    eventName: z.string(),
    skipped: z.boolean().optional(),
    reason: z.string().optional(),
  }).optional()
});

export const EventListOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    events: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
  }).optional()
});

export const EventStatusOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    name: z.string(),
    event: z.record(z.string(), z.unknown()).optional(),
  }).optional()
});

export const SchedulerStatusOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    schedulerEnabled: z.boolean(),
    schedulerStatus: z.string(),
    status: z.string(),
    eventCounts: z.array(z.record(z.string(), z.unknown())),
    recentlyExecuted: z.array(z.record(z.string(), z.unknown())),
  }).optional()
});
