import { z } from "zod";
import { BaseOutputSchema } from "./output-schemas.js";

// =============================================================================
// Input Schemas
// =============================================================================

export const EventCreateSchemaBase = z.object({
  name: z.string().optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().optional().describe("Alias for name"),
  event: z.string().optional().describe("Alias for name"),
  schedule: z.string().optional().describe("Event schedule string (e.g., 'EVERY 1 DAY'). Note: Can also use interval."),
  interval: z.string().optional().describe("Alias for schedule"),
  body: z.string().optional().describe("SQL statement(s) to execute. Note: Can also use sql or query."),
  sql: z.string().optional().describe("Alias for body"),
  query: z.string().optional().describe("Alias for body"),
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
  comment: z.string().optional().describe("Event comment"),
  ifNotExists: z.boolean().optional().default(false).describe("Add IF NOT EXISTS clause"),
});

export const EventCreateSchema = z.object({
  name: z.string().optional(),
  eventName: z.string().optional(),
  event: z.string().optional(),
  schedule: z.string().optional(),
  interval: z.string().optional(),
  body: z.string().optional(),
  sql: z.string().optional(),
  query: z.string().optional(),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).default("NOT PRESERVE"),
  status: z.enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"]).default("ENABLE"),
  comment: z.string().optional(),
  ifNotExists: z.boolean().default(false),
}).transform(data => ({
  name: data.name ?? data.eventName ?? data.event ?? "",
  schedule: data.schedule ?? data.interval ?? "",
  body: data.body ?? data.sql ?? data.query ?? "",
  onCompletion: data.onCompletion,
  status: data.status,
  comment: data.comment,
  ifNotExists: data.ifNotExists,
})).refine(data => data.name !== "", { message: "name (or eventName alias) is required" })
  .refine(data => data.schedule !== "", { message: "schedule is required" })
  .refine(data => data.body !== "", { message: "body is required" });


export const EventAlterSchemaBase = z.object({
  name: z.string().optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().optional().describe("Alias for name"),
  event: z.string().optional().describe("Alias for name"),
  newName: z.string().optional().describe("New event name (for rename)"),
  schedule: z.string().optional().describe("New schedule configuration. Note: Can also use interval."),
  interval: z.string().optional().describe("Alias for schedule"),
  body: z.string().optional().describe("New SQL statement(s). Note: Can also use sql or query."),
  sql: z.string().optional().describe("Alias for body"),
  query: z.string().optional().describe("Alias for body"),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).optional(),
  status: z
    .enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"])
    .optional()
    .describe("Event status"),
  comment: z.string().optional(),
});

export const EventAlterSchema = z.object({
  name: z.string().optional(),
  eventName: z.string().optional(),
  event: z.string().optional(),
  newName: z.string().optional(),
  schedule: z.string().optional(),
  interval: z.string().optional(),
  body: z.string().optional(),
  sql: z.string().optional(),
  query: z.string().optional(),
  onCompletion: z.enum(["PRESERVE", "NOT PRESERVE"]).optional(),
  status: z.enum(["ENABLE", "DISABLE", "DISABLE ON SLAVE"]).optional(),
  comment: z.string().optional(),
}).transform(data => ({
  name: data.name ?? data.eventName ?? data.event ?? "",
  newName: data.newName,
  schedule: data.schedule ?? data.interval,
  body: data.body ?? data.sql ?? data.query,
  onCompletion: data.onCompletion,
  status: data.status,
  comment: data.comment,
})).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


export const EventDropSchemaBase = z.object({
  name: z.string().optional().describe("Event name to drop. Note: Do not use eventName."),
  eventName: z.string().optional().describe("Alias for name"),
  event: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (defaults to current database)"),
  schemaName: z.string().optional().describe("Alias for schema"),
  database: z.string().optional().describe("Alias for schema"),
  ifExists: z.boolean().optional().default(false).describe("Add IF EXISTS clause"),
});

export const EventDropSchema = z.object({
  name: z.string().optional(),
  eventName: z.string().optional(),
  event: z.string().optional(),
  schema: z.string().optional(),
  schemaName: z.string().optional(),
  database: z.string().optional(),
  ifExists: z.boolean().default(false),
}).transform(data => ({
  name: data.name ?? data.eventName ?? data.event ?? "",
  schema: (data.schema ?? data.schemaName ?? data.database) === "" ? undefined : (data.schema ?? data.schemaName ?? data.database),
  ifExists: data.ifExists,
})).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


function parseStrictSafeInt(val: unknown): unknown {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isSafeInteger(n)) return n;
    }
  }
  return val;
}

export const EventListSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  schemaName: z.string().optional().describe("Alias for schema"),
  database: z.string().optional().describe("Alias for schema"),
  pattern: z.string().optional().describe("Pattern to filter event names by (LIKE). Note: Can also use name."),
  name: z.string().optional().describe("Alias for pattern"),
  eventName: z.string().optional().describe("Alias for pattern"),
  event: z.string().optional().describe("Alias for pattern"),
  status: z
    .enum(["ENABLED", "DISABLED", "SLAVESIDE_DISABLED", "REPLICA_SIDE_DISABLED"])
    .optional()
    .describe("Filter by status"),
  limit: z.preprocess(
    parseStrictSafeInt,
    z.number().int().min(1).max(1000).default(50),
  ).describe("Maximum number of results to return"),
  offset: z.preprocess(
    parseStrictSafeInt,
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  ).describe("Number of results to skip"),
});

export const EventListSchema = z.object({
  schema: z.string().optional(),
  schemaName: z.string().optional(),
  database: z.string().optional(),
  pattern: z.string().optional(),
  name: z.string().optional(),
  eventName: z.string().optional(),
  event: z.string().optional(),
  status: z.enum(["ENABLED", "DISABLED", "SLAVESIDE_DISABLED", "REPLICA_SIDE_DISABLED"]).optional(),
  limit: z.preprocess(parseStrictSafeInt, z.number().int().min(1).max(1000).default(50)),
  offset: z.preprocess(
    parseStrictSafeInt,
    z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  ),
}).transform(data => ({
  schema: (data.schema ?? data.schemaName ?? data.database) === "" ? undefined : (data.schema ?? data.schemaName ?? data.database),
  pattern: data.pattern ?? data.name ?? data.eventName ?? data.event,
  status: data.status,
  limit: data.limit,
  offset: data.offset,
}));


export const EventStatusSchemaBase = z.object({
  name: z.string().optional().describe("Event name. Note: Do not use eventName."),
  eventName: z.string().optional().describe("Alias for name"),
  event: z.string().optional().describe("Alias for name"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  schemaName: z.string().optional().describe("Alias for schema"),
  database: z.string().optional().describe("Alias for schema"),
});

export const EventStatusSchema = z.object({
  name: z.string().optional(),
  eventName: z.string().optional(),
  event: z.string().optional(),
  schema: z.string().optional(),
  schemaName: z.string().optional(),
  database: z.string().optional(),
}).transform(data => ({
  name: data.name ?? data.eventName ?? data.event ?? "",
  schema: (data.schema ?? data.schemaName ?? data.database) === "" ? undefined : (data.schema ?? data.schemaName ?? data.database),
})).refine(data => data.name !== "", { message: "name (or eventName alias) is required" });


export const SchedulerStatusSchemaBase = z.object({});

export const SchedulerStatusSchema = z.object({}).transform(() => ({}));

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
