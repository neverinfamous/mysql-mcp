import { z } from "zod";
import { booleanCoerce, ShellToolBaseSchema } from "./base.js";

// --- ShellExecute ---
export const ShellExecuteSchema = ShellToolBaseSchema.extend({
  command: z.string().max(500_000).describe("MySQL Shell command or SQL query to execute"),
  language: z
    .enum(["sql", "javascript", "python"])
    .optional()
    .default("sql")
    .describe("Execution language context"),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(3600000)
    .optional()
    .describe("Execution timeout in milliseconds"),
  database: z
    .string()
    .max(64)
    .optional()
    .describe("Optional database to switch to before execution"),
}).strict();

// --- ShellScript ---
export const ShellScriptSchema = ShellToolBaseSchema.extend({
  path: z.string().max(1024).describe("Path to script file"),
  language: z
    .enum(["sql", "javascript", "python"])
    .optional()
    .describe("Script language (inferred from extension if omitted)"),
  arguments: z
    .array(z.string().max(4096))
    .max(100)
    .optional()
    .describe("Arguments to pass to the script"),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(3600000)
    .optional()
    .describe("Execution timeout in milliseconds"),
  interactive: booleanCoerce
    .optional()
    .default(false)
    .describe("Run script in interactive mode"),
}).strict();
