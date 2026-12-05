import { z } from "zod";
import { booleanCoerce, booleanSchemaParam } from "./base.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

export const ShellRunScriptInputSchemaBase = z
  .object({
    script: z.string().max(500_000).optional().describe("Script content to execute"),
    sql: z.string().max(500_000).optional().describe("Alias for script"),
    query: z.string().max(500_000).optional().describe("Alias for script"),
    command: z.string().max(500_000).optional().describe("Alias for script"),
    code: z.string().max(500_000).optional().describe("Alias for script"),
    scriptPath: z.string().max(1024).optional().describe("Path to script file to execute"),
    path: z.string().max(1024).optional().describe("Alias for scriptPath"),
    file: z.string().max(1024).optional().describe("Alias for scriptPath"),
    filepath: z.string().max(1024).optional().describe("Alias for scriptPath"),
    language: z
      .enum(["js", "py", "sql", "javascript", "python"])
      .optional()
      .default("js")
      .describe("Script language (JavaScript, Python, or SQL)"),
    dryRun: booleanSchemaParam.optional().describe("If true, perform a dry run without executing"),
    timeout: z
      .union([z.number(), z.string()])
      .optional()
      .describe("Timeout in milliseconds (default: 60 seconds)"),
  })
  .strict()
  .describe("Execute JavaScript, Python, or SQL script via MySQL Shell");

export const ShellRunScriptInputSchema = z
  .object({
    script: z.string().max(500_000).optional(),
    sql: z.string().max(500_000).optional(),
    query: z.string().max(500_000).optional(),
    command: z.string().max(500_000).optional(),
    code: z.string().max(500_000).optional(),
    scriptPath: z.string().max(1024).optional(),
    path: z.string().max(1024).optional(), // alias
    file: z.string().max(1024).optional(), // alias
    filepath: z.string().max(1024).optional(), // alias
    language: z
      .enum(["js", "py", "sql", "javascript", "python"])
      .optional()
      .default("js"),
    dryRun: booleanCoerce.optional(),
    timeout: z
      .preprocess(coerceStrictInt, z.number().int().min(1000).max(3600000))
      .optional()
      .default(60000),
  })
  .strict()
  .transform((data) => {
    let resolvedScript = "";
    for (const k of ["script", "sql", "query", "command", "code"] as const) {
      const raw = data[k];
      if (raw !== undefined) {
        resolvedScript =
          typeof raw === "string"
            ? raw
            : typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint"
              ? String(raw)
              : (JSON.stringify(raw) ?? "");
        break;
      }
    }
    return {
      script: resolvedScript,
      scriptPath: data.scriptPath ?? data.path ?? data.file ?? data.filepath ?? "",
      language: data.language,
      dryRun: data.dryRun ?? false,
      timeout: data.timeout,
    };
  })
  .refine((data) => data.script !== "" || data.scriptPath !== "", {
    message: "Either script content or scriptPath must be provided",
  });
