import { z } from "zod";
import { ErrorResponseFields } from "../../schemas/error-response-fields.js";
import { preprocessExecuteCodeParams } from "../../schemas/preprocess-utils.js";

export const ExecuteCodeSchemaBase = z.object({
  code: z
    .string()
    .max(50 * 1024, "code cannot exceed 50KB")
    .optional()
    .describe(
      "TypeScript/JavaScript code to execute. Use mysql.{group}.{method}() for database operations. Note: Pass code, not script, javascript, or query.",
    ),
  script: z.string().max(50 * 1024).optional().describe("Alias for code"),
  query: z.string().max(50 * 1024).optional().describe("Alias for code"),
  sql: z.string().max(50 * 1024).optional().describe("Alias for code"),
  javascript: z.string().max(50 * 1024).optional().describe("Alias for code"),
  js: z.string().max(50 * 1024).optional().describe("Alias for code"),
  command: z.string().max(50 * 1024).optional().describe("Alias for code"),
  execute: z.string().max(50 * 1024).optional().describe("Alias for code"),
  eval: z.string().max(50 * 1024).optional().describe("Alias for code"),
  timeout: z
    .number()
    .int()
    .min(1)
    .max(30000)
    .optional()
    .describe("Execution timeout in milliseconds (max 30000, default 30000)"),
  readonly: z
    .boolean()
    .optional()
    .describe(
      "If true, restricts to read-only operations (also accepts readOnly / read_only aliases)",
    ),
  readOnly: z
    .boolean()
    .optional()
    .describe("Compatibility alias for readonly"),
  read_only: z
    .boolean()
    .optional()
    .describe("Compatibility alias for readonly"),
}).strict();

export const ExecuteCodeSchema = z
  .preprocess(
    preprocessExecuteCodeParams,
    z.object({
      code: z.string().max(50 * 1024).optional(),
      script: z.string().max(50 * 1024).optional(),
      query: z.string().max(50 * 1024).optional(),
      sql: z.string().max(50 * 1024).optional(),
      javascript: z.string().max(50 * 1024).optional(),
      js: z.string().max(50 * 1024).optional(),
      command: z.string().max(50 * 1024).optional(),
      execute: z.string().max(50 * 1024).optional(),
      eval: z.string().max(50 * 1024).optional(),
      timeout: z.number().int().min(1).max(30000).optional(),
      readonly: z.boolean().optional(),
      readOnly: z.boolean().optional(),
      read_only: z.boolean().optional(),
    }).strict(),
  )
  .transform((data) => ({
    code: data.code ?? "",
    timeout: data.timeout,
    readonly: data.readonly,
  }))
  .refine((data) => data.code !== "", {
    message: "code (or alias like script/query) is required",
  });

export const ExecuteCodeOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the code executed successfully"),
    result: z
      .unknown()
      .optional()
      .describe("Return value from the executed code"),
    error: z.string().optional().describe("Error message if execution failed"),
    logs: z.array(z.string()).optional().describe("Captured console output from execution"),
    metrics: z
      .object({
        wallTimeMs: z
          .number()
          .optional()
          .describe("Wall clock execution time in milliseconds"),
        cpuTimeMs: z.number().optional().describe("CPU time used in milliseconds"),
        memoryUsedMb: z.number().optional().describe("Memory used in megabytes"),
        tokenEstimate: z
          .number()
          .optional()
          .describe("Estimated token count of the result (~4 bytes per token)"),
      })
      .optional()
      .describe("Execution performance metrics"),
    hint: z
      .string()
      .optional()
      .describe("Helpful tip or additional information"),
  })
  .extend(ErrorResponseFields.shape);
