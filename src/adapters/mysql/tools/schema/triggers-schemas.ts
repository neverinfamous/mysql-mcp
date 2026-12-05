/**
 * MySQL Schema Trigger Zod Schemas
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { z } from "zod";
import { BaseOutputSchema } from "../../schemas/output-schemas.js";

const TRIGGER_NAME_KEYS = ["name", "triggerName"] as const;
const TRIGGER_TABLE_KEYS = ["table", "tableName", "name"] as const;
const TRIGGER_SCHEMA_KEYS = ["schema", "database", "dbName"] as const;
const TRIGGER_BODY_KEYS = ["body", "statement", "definition"] as const;

const extractNestedString = (
  v: unknown,
  allowedKeys: readonly string[],
): string | undefined => {
  if (typeof v === "string") return v === "" ? undefined : v;
  if (typeof v === "object" && v !== null) {
    const inner = isRecord(v) ? v : {};
    for (const key of allowedKeys) {
      const extracted = inner[key];
      if (typeof extracted === "string" && extracted !== "") return extracted;
    }
  }
  return undefined;
};

export const ListTriggersSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Filter by table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name to list triggers for (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  dbName: z.string().max(64).optional().describe("Alias for schema"),
  limit: z.number().int().min(1).max(1000).default(50).describe("Maximum number of results to return"),
  offset: z.number().int().min(0).max(1_000_000).default(0).describe("Number of results to skip"),
}).strict();

export const ListTriggersSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const table =
        extractNestedString(obj["table"], TRIGGER_TABLE_KEYS) ??
        extractNestedString(obj["tableName"], TRIGGER_TABLE_KEYS);
      const schema =
        extractNestedString(obj["schema"], TRIGGER_SCHEMA_KEYS) ??
        extractNestedString(obj["database"], TRIGGER_SCHEMA_KEYS) ??
        extractNestedString(obj["dbName"], TRIGGER_SCHEMA_KEYS);
      for (const alias of ["tableName", "database", "dbName"]) {
        Reflect.deleteProperty(obj, alias);
      }
      if (table !== undefined) obj["table"] = table;
      else Reflect.deleteProperty(obj, "table");
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      return obj;
    }
    return val;
  },
  z.object({
    table: z.string().max(130).optional(),
    schema: z.string().max(64).optional(),
    limit: z
      .preprocess(
        coerceStrictInt,
        z
          .number()
          .int("Limit must be an integer")
          .min(1, "Limit must be at least 1")
          .max(1000, "Limit cannot exceed 1000"),
      )
      .default(50),
    offset: z
      .preprocess(
        coerceStrictInt,
        z
          .number()
          .int("Offset cannot be fractional")
          .min(0, "Offset cannot be negative")
          .max(Number.MAX_SAFE_INTEGER),
      )
      .default(0),
  }).strict(),
);

export const ListTriggersOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      triggers: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .optional(),
});

export const CreateTriggerSchemaBase = z.object({
  name: z.string().max(64).default("").describe("Trigger name"),
  triggerName: z.string().max(64).default("").describe("Alias for name"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  table: z.string().max(130).default("").describe("Table the trigger is on"),
  tableName: z.string().max(130).default("").describe("Alias for table"),
  timing: z.enum(["BEFORE", "AFTER"]).describe("Trigger timing"),
  event: z.enum(["INSERT", "UPDATE", "DELETE"]).describe("Trigger event"),
  body: z
    .string()
    .max(100_000)
    .default("")
    .describe("Trigger body SQL (e.g., SET NEW.updated_at = NOW())"),
  statement: z.string().max(100_000).default("").describe("Alias for body"),
  definition: z.string().max(100_000).default("").describe("Alias for body"),
  order: z.enum(["FOLLOWS", "PRECEDES"]).optional().describe("Trigger ordering"),
  otherTrigger: z
    .string()
    .max(64)
    .optional()
    .describe("Trigger name for FOLLOWS/PRECEDES"),
  ifNotExists: z
    .boolean()
    .default(false)
    .describe("Use IF NOT EXISTS (MySQL 8.0.29+)"),
}).strict();

export const CreateTriggerSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const name =
        extractNestedString(obj["name"], TRIGGER_NAME_KEYS) ??
        extractNestedString(obj["triggerName"], TRIGGER_NAME_KEYS);
      const schema =
        extractNestedString(obj["schema"], TRIGGER_SCHEMA_KEYS) ??
        extractNestedString(obj["database"], TRIGGER_SCHEMA_KEYS);
      const table =
        extractNestedString(obj["table"], TRIGGER_TABLE_KEYS) ??
        extractNestedString(obj["tableName"], TRIGGER_TABLE_KEYS);
      const body =
        extractNestedString(obj["body"], TRIGGER_BODY_KEYS) ??
        extractNestedString(obj["statement"], TRIGGER_BODY_KEYS) ??
        extractNestedString(obj["definition"], TRIGGER_BODY_KEYS);
      for (const alias of ["triggerName", "database", "tableName", "statement", "definition"]) {
        Reflect.deleteProperty(obj, alias);
      }
      if (name !== undefined) obj["name"] = name;
      else Reflect.deleteProperty(obj, "name");
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      if (table !== undefined) obj["table"] = table;
      else Reflect.deleteProperty(obj, "table");
      if (body !== undefined) obj["body"] = body;
      else Reflect.deleteProperty(obj, "body");
      return obj;
    }
    return val;
  },
  z
    .object({
      name: z.string().max(64).default(""),
      schema: z.string().max(64).optional(),
      table: z.string().max(130).default(""),
      timing: z.enum(["BEFORE", "AFTER"]),
      event: z.enum(["INSERT", "UPDATE", "DELETE"]),
      body: z.string().max(100_000).default(""),
      order: z.enum(["FOLLOWS", "PRECEDES"]).optional(),
      otherTrigger: z.string().max(64).optional(),
      ifNotExists: z.boolean().default(false),
    }).strict()
    .refine((data) => data.name !== "", {
      message: "Trigger name is required",
      path: ["name"],
    })
    .refine((data) => data.table !== "", {
      message: "Table name is required",
      path: ["table"],
    })
    .refine((data) => data.body !== "", {
      message: "Trigger body is required",
      path: ["body"],
    })
    .refine((data) => !(data.order && !data.otherTrigger), {
      message: "otherTrigger is required when order is specified",
      path: ["otherTrigger"],
    })
    .refine((data) => !(data.otherTrigger && !data.order), {
      message: "order is required when otherTrigger is specified",
      path: ["order"],
    }),
);

export const CreateTriggerOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      triggerName: z.string(),
    })
    .optional(),
});

export const DropTriggerSchemaBase = z.object({
  name: z.string().max(64).default("").describe("Trigger name"),
  triggerName: z.string().max(64).default("").describe("Alias for name"),
  schema: z
    .string()
    .max(64)
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().max(64).optional().describe("Alias for schema"),
  ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
}).strict();

export const DropTriggerSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = { ...(isRecord(val) ? val : {}) };
      const name =
        extractNestedString(obj["name"], TRIGGER_NAME_KEYS) ??
        extractNestedString(obj["triggerName"], TRIGGER_NAME_KEYS);
      const schema =
        extractNestedString(obj["schema"], TRIGGER_SCHEMA_KEYS) ??
        extractNestedString(obj["database"], TRIGGER_SCHEMA_KEYS);
      for (const alias of ["triggerName", "database"]) {
        Reflect.deleteProperty(obj, alias);
      }
      if (name !== undefined) obj["name"] = name;
      else Reflect.deleteProperty(obj, "name");
      if (schema !== undefined) obj["schema"] = schema;
      else Reflect.deleteProperty(obj, "schema");
      return obj;
    }
    return val;
  },
  z
    .object({
      name: z.string().max(64).default(""),
      schema: z.string().max(64).optional(),
      ifExists: z.boolean().default(false),
    }).strict()
    .refine((data) => data.name !== "", {
      message: "Trigger name is required",
      path: ["name"],
    }),
);

export const DropTriggerOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      triggerName: z.string().optional(),
      skipped: z.boolean().optional(),
      reason: z.string().optional(),
    })
    .optional(),
});
