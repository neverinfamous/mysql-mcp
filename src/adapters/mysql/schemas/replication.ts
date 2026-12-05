import { z } from "zod";
import { coerceStrictInt } from "../../../utils/validators.js";
import { BaseOutputSchema } from "./output-schemas.js";
import { preprocessBinlogEventsParams } from "./preprocess-utils.js";

// =============================================================================
// Replication Schemas
// =============================================================================

export const BinlogEventsSchemaBase = z.object({
  logFile: z.string().max(255).optional().describe("Binlog file name"),
  file: z.string().max(255).optional().describe("Alias for logFile"),
  filename: z.string().max(255).optional().describe("Alias for logFile"),
  fileName: z.string().max(255).optional().describe("Alias for logFile"),
  binlog: z.string().max(255).optional().describe("Alias for logFile"),
  log_file: z.string().max(255).optional().describe("Alias for logFile"),
  name: z.string().max(255).optional().describe("Alias for logFile"),
  position: z.union([z.number(), z.string().max(32)]).optional().describe("Starting position"),
  pos: z.union([z.number(), z.string().max(32)]).optional().describe("Alias for position"),
  start: z.union([z.number(), z.string().max(32)]).optional().describe("Alias for position"),
  limit: z
    .union([z.number(), z.string().max(32)])
    .optional()
    .describe(
      "Maximum events to return (default: 5). Set higher for more events.",
    ),
}).strict();

export const BinlogEventsSchema = z.preprocess(
  preprocessBinlogEventsParams,
  z.object({
    logFile: z
      .string()
      .min(1, "Invalid logFile: cannot be an empty string")
      .max(255)
      .optional()
      .describe("Binlog file name (aliases: file, filename, fileName, binlog)"),
    position: z
      .preprocess(
        coerceStrictInt,
        z
          .number()
          .int("Invalid position: must be an integer")
          .nonnegative("Invalid position: must be greater than or equal to 0"),
      )
      .optional()
      .describe("Starting position (alias: pos)"),
    limit: z
      .preprocess(
        coerceStrictInt,
        z
          .number()
          .int("Invalid limit: must be an integer")
          .nonnegative()
          .max(50, "Limit capped at 50 to prevent payload exhaustion"),
      )
      .optional()
      .default(5)
      .describe(
        "Maximum events to return (default: 5, max: 50). Set higher for more events.",
      ),
  }).strict()
);

export const MasterStatusOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    status: z.record(z.string(), z.unknown()).optional(),
  }).loose().optional(),
});

export const SlaveStatusOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    status: z.record(z.string(), z.unknown()).optional(),
    configured: z.boolean().optional(),
  }).loose().optional(),
});

export const BinlogEventsOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    events: z.array(z.record(z.string(), z.unknown())),
  }).loose().optional(),
});

export const GtidStatusOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    gtidExecuted: z.unknown(),
    gtidPurged: z.unknown(),
    gtidMode: z.unknown(),
  }).loose().optional(),
});

export const ReplicationLagOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    lagSeconds: z.union([z.number(), z.null()]).optional(),
    ioRunning: z.string().nullish(),
    sqlRunning: z.string().nullish(),
    lastError: z.string().nullish(),
  }).loose().optional(),
});
