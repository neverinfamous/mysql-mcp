import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";

export const ShellCheckUpgradeInputSchemaBase = z
  .object({
    targetVersion: z
      .string()
      .max(32)
      .regex(/^\d+\.\d+\.\d+$/, "Target version must be a valid version string like '8.0.40'")
      .optional()
      .describe(
        'Target MySQL version to check compatibility for (e.g., "8.0.40", "8.4.0")',
      ),
    outputFormat: z.preprocess(
      (val) => (typeof val === "string" ? val.toUpperCase() : val),
      z.enum(["TEXT", "JSON"])
    )
      .optional()
      .default("JSON")
      .describe("Output format"),
  }).strict()
  .describe(
    "Check server upgrade compatibility using util.checkForServerUpgrade()",
  );

export const ShellCheckUpgradeInputSchema = z.preprocess(
  (val: unknown) => {
    if (val === undefined || val === null || typeof val !== "object") return val;
    const obj = toRecord(val);
    const tv = obj["targetVersion"];
    return {
      ...obj,
      targetVersion:
        typeof tv === "string" || typeof tv === "number" ? String(tv) : tv,
    };
  },
  ShellCheckUpgradeInputSchemaBase
);
