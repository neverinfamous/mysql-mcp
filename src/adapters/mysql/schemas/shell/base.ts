import { z } from "zod";

/**
 * Coerce string booleans to boolean type for handler-side MCP compatibility.
 */
export function coerceBooleanParam(val: unknown): unknown {
  if (typeof val === "string") {
    const lower = val.toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return val;
}

/**
 * Coerce string booleans to boolean type for MCP compatibility
 */
export const booleanCoerce = z.preprocess(coerceBooleanParam, z.boolean());

/**
 * Typed boolean/string union for registration `*SchemaBase` definitions so
 * `tools/list` JSON Schema emits typed alternatives instead of `{}`.
 */
export const booleanSchemaParam = z.union([
  z.boolean(),
  z.enum(["true", "false", "1", "0"]),
]);

/**
 * Base parameters common to shell tools
 */
export const ShellToolBaseSchema = z.object({
  format: z
    .enum([
      "text",
      "json",
      "table",
      "csv",
      "tsv",
      "vertical",
      "TEXT",
      "JSON",
      "TABLE",
      "CSV",
      "TSV",
      "VERTICAL",
    ])
    .optional()
    .default("text")
    .describe("Output format"),
}).strict();
