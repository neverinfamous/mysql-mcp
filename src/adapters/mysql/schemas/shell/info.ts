import { z } from "zod";
import { ShellToolBaseSchema } from "./base.js";

// --- ShellStatus ---
export const ShellStatusSchemaBase = ShellToolBaseSchema.extend({
  extended: z
    .boolean()
    .optional()
    .default(false)
    .describe("Return extended status information including global variables"),
}).strict();

export const ShellStatusSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    return val;
  },
  ShellStatusSchemaBase
);

// --- ShellInfo ---
export const ShellInfoSchemaBase = ShellToolBaseSchema.extend({
  detailed: z
    .boolean()
    .optional()
    .default(false)
    .describe("Return detailed environment information"),
}).strict();

export const ShellInfoSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    return val;
  },
  ShellInfoSchemaBase
);

// --- ShellVersion ---
export const ShellVersionInputSchemaBase = z.object({}).strict();

export const ShellVersionInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return {};
    return val;
  },
  ShellVersionInputSchemaBase
);
