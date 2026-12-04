/**
 * MySQL Schema Trigger Zod Schemas
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { z } from "zod";
import { BaseOutputSchema } from "../../schemas/output-schemas.js";

const extractNestedString = (v: unknown): string | undefined => {
  if (typeof v === "string") return v === "" ? undefined : v;
  if (typeof v === "object" && v !== null) {
    const inner = (isRecord(v) ? v : {});
    const extracted =
      inner["name"] ??
      inner["triggerName"] ??
      inner["tableName"] ??
      inner["table"] ??
      inner["schema"] ??
      inner["database"] ??
      inner["dbName"] ??
      inner["body"] ??
      inner["statement"] ??
      inner["definition"];
    if (typeof extracted === "string" && extracted !== "") return extracted;
  }
  return undefined;
};

export const ListTriggersSchemaBase = z.object({
  table: z.string().optional().describe("Filter by table name"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z
    .string()
    .optional()
    .describe("Schema name to list triggers for (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  dbName: z.string().optional().describe("Alias for schema"),
  limit: z.number().default(50).describe("Maximum number of results to return"),
  offset: z.number().default(0).describe("Number of results to skip"),
});

export const ListTriggersSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = (isRecord(val) ? val : {});
      return {
        ...obj,
        table:
          extractNestedString(obj["table"]) ??
          extractNestedString(obj["tableName"]),
        schema:
          extractNestedString(obj["schema"]) ??
          extractNestedString(obj["database"]) ??
          extractNestedString(obj["dbName"]),
      };
    }
    return val;
  },
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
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
          .min(0, "Offset cannot be negative"),
      )
      .default(0),
  }),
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
  name: z.string().default("").describe("Trigger name"),
  triggerName: z.string().default("").describe("Alias for name"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  table: z.string().default("").describe("Table the trigger is on"),
  tableName: z.string().default("").describe("Alias for table"),
  timing: z.enum(["BEFORE", "AFTER"]).describe("Trigger timing"),
  event: z.enum(["INSERT", "UPDATE", "DELETE"]).describe("Trigger event"),
  body: z
    .string()
    .default("")
    .describe("Trigger body SQL (e.g., SET NEW.updated_at = NOW())"),
  statement: z.string().default("").describe("Alias for body"),
  definition: z.string().default("").describe("Alias for body"),
  order: z.enum(["FOLLOWS", "PRECEDES"]).optional().describe("Trigger ordering"),
  otherTrigger: z
    .string()
    .optional()
    .describe("Trigger name for FOLLOWS/PRECEDES"),
  ifNotExists: z
    .boolean()
    .default(false)
    .describe("Use IF NOT EXISTS (MySQL 8.0.29+)"),
});

export const CreateTriggerSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = (isRecord(val) ? val : {});
      return {
        ...obj,
        name:
          extractNestedString(obj["name"]) ??
          extractNestedString(obj["triggerName"]),
        schema:
          extractNestedString(obj["schema"]) ??
          extractNestedString(obj["database"]),
        table:
          extractNestedString(obj["table"]) ??
          extractNestedString(obj["tableName"]),
        body:
          extractNestedString(obj["body"]) ??
          extractNestedString(obj["statement"]) ??
          extractNestedString(obj["definition"]),
      };
    }
    return val;
  },
  z
    .object({
      name: z.string().default(""),
      schema: z.string().optional(),
      table: z.string().default(""),
      timing: z.enum(["BEFORE", "AFTER"]),
      event: z.enum(["INSERT", "UPDATE", "DELETE"]),
      body: z.string().default(""),
      order: z.enum(["FOLLOWS", "PRECEDES"]).optional(),
      otherTrigger: z.string().optional(),
      ifNotExists: z.boolean().default(false),
    })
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
  name: z.string().default("").describe("Trigger name"),
  triggerName: z.string().default("").describe("Alias for name"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (defaults to current database)"),
  database: z.string().optional().describe("Alias for schema"),
  ifExists: z.boolean().default(false).describe("Use IF EXISTS"),
});

export const DropTriggerSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "object" && val !== null) {
      const obj = (isRecord(val) ? val : {});
      return {
        ...obj,
        name:
          extractNestedString(obj["name"]) ??
          extractNestedString(obj["triggerName"]),
        schema:
          extractNestedString(obj["schema"]) ??
          extractNestedString(obj["database"]),
      };
    }
    return val;
  },
  z
    .object({
      name: z.string().default(""),
      schema: z.string().optional(),
      ifExists: z.boolean().default(false),
    })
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
