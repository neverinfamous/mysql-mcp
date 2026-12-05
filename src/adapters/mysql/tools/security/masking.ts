/**
 * MySQL Security - Data Masking Tool
 *
 * Extracted from data-protection.ts for modularity.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { SecurityMaskDataOutputSchema } from "../../schemas/security.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY } from "../../../../utils/annotations.js";

const MaskDataSchemaBase = z.object({
  value: z.unknown().optional().describe("Value to mask"),
  data: z.unknown().optional().describe("Alias for value"),
  text: z.unknown().optional().describe("Alias for value"),
  input: z.unknown().optional().describe("Alias for value"),
  type: z
    .unknown()
    .optional()
    .describe(
      "Masking type. Note: Must be one of: 'email', 'phone', 'ssn', 'credit_card', 'partial'.",
    ),
  maskType: z.unknown().optional().describe("Alias for type"),
  keepFirst: z.unknown().optional().describe("Characters to keep from start"),
  keepLast: z.unknown().optional().describe("Characters to keep from end"),
  maskChar: z.unknown().optional().describe("Character to use for masking"),
  includeOriginal: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .optional()
    .describe("Include original unmasked value in response (default: false)"),
}).strict();

const MASK_TYPE_ALIASES = new Map<string, string>([
  ["cc", "credit_card"],
  ["creditcard", "credit_card"],
  ["card", "credit_card"],
  ["pan", "credit_card"],
  ["social", "ssn"],
  ["socialsecurity", "ssn"],
  ["sin", "ssn"],
  ["nin", "ssn"],
  ["mail", "email"],
  ["telephone", "phone"],
  ["cell", "phone"],
  ["mobile", "phone"],
]);

function parseBoolFlag(val: unknown): unknown {
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true") return true;
    if (lower === "false") return false;
  }
  return val;
}

const MaskDataSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val !== "object" || val === null) return val;
    const raw = { ...(isRecord(val) ? val : {}) };
    const valueVal = raw["value"] ?? raw["data"] ?? raw["text"] ?? raw["input"];
    const rawType = raw["type"] ?? raw["maskType"];
    let mappedType = rawType;
    if (typeof rawType === "string") {
      const normalized = rawType.toLowerCase().replace(/[\s-_]/g, "");
      mappedType = MASK_TYPE_ALIASES.get(normalized) ?? rawType.toLowerCase();
    }
    const includeOriginalVal = parseBoolFlag(raw["includeOriginal"]);
    for (const alias of ["data", "text", "input", "maskType"]) {
      Reflect.deleteProperty(raw, alias);
    }
    if (valueVal !== undefined) raw["value"] = valueVal;
    else Reflect.deleteProperty(raw, "value");
    if (mappedType !== undefined) raw["type"] = mappedType;
    else Reflect.deleteProperty(raw, "type");
    if (includeOriginalVal !== undefined) raw["includeOriginal"] = includeOriginalVal;
    else Reflect.deleteProperty(raw, "includeOriginal");
    return raw;
  },
  z.object({
    value: z.union([z.string().max(100_000), z.number()]).transform(String),
    type: z.enum(["email", "phone", "ssn", "credit_card", "partial"]),
    keepFirst: z.preprocess(coerceStrictInt, z.number().int().min(0).max(1000)).default(0),
    keepLast: z.preprocess(coerceStrictInt, z.number().int().min(0).max(1000)).default(0),
    maskChar: z
      .string()
      .length(1, "maskChar must be a single character")
      .default("*"),
    includeOriginal: z.boolean().default(false),
  }).strict(),
);

function maskDigitsPreservingPrefix(
  value: string,
  maskChar: string,
  keepFirstDigits: number,
  digitsToMaskCount: number,
): string {
  let kept = 0;
  let toMask = digitsToMaskCount;
  return value.replace(/\d/g, (match) => {
    if (kept < keepFirstDigits) {
      kept++;
      return match;
    }
    if (toMask > 0) {
      toMask--;
      return maskChar;
    }
    return match;
  });
}

function maskEmailValue(value: string, maskChar: string): string {
  const atIndex = value.indexOf("@");
  if (atIndex <= 0) return maskChar.repeat(value.length);
  const localPart = value.substring(0, atIndex);
  const domain = value.substring(atIndex);
  const maskedLocal =
    localPart.length > 2
      ? localPart[0] +
        maskChar.repeat(localPart.length - 2) +
        localPart[localPart.length - 1]
      : maskChar.repeat(localPart.length);
  return maskedLocal + domain;
}

function computeMaskedResult(
  value: string,
  type: "email" | "phone" | "ssn" | "credit_card" | "partial",
  keepFirst: number,
  keepLast: number,
  maskChar: string,
): { masked: string; warning?: string } {
  if (type === "email") {
    return { masked: maskEmailValue(value, maskChar) };
  }
  if (type === "phone") {
    const digits = value.replace(/\D/g, "");
    if (digits.length <= 4) {
      return {
        masked: maskChar.repeat(value.length),
        warning:
          "Value too short for phone format (expected more than 4 digits); fully masked instead",
      };
    }
    return {
      masked: maskDigitsPreservingPrefix(value, maskChar, 0, digits.length - 4),
    };
  }
  if (type === "ssn") {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 9) {
      return {
        masked: maskChar.repeat(value.length),
        warning:
          "Value too short for ssn format (expected at least 9 digits); fully masked instead",
      };
    }
    return {
      masked: maskDigitsPreservingPrefix(value, maskChar, 0, digits.length - 4),
    };
  }
  if (type === "credit_card") {
    const digits = value.replace(/\D/g, "");
    if (digits.length <= 8) {
      return {
        masked: maskChar.repeat(value.length),
        warning:
          "Value too short for credit_card format (expected more than 8 digits); fully masked instead",
      };
    }
    return {
      masked: maskDigitsPreservingPrefix(value, maskChar, 4, digits.length - 8),
    };
  }
  if (keepFirst + keepLast >= value.length) {
    return {
      masked: value,
      warning:
        "Masking ineffective: keepFirst + keepLast covers entire value length; returned unchanged",
    };
  }
  const maskLength = value.length - keepFirst - keepLast;
  return {
    masked:
      value.slice(0, keepFirst) +
      maskChar.repeat(maskLength) +
      (keepLast > 0 ? value.slice(-keepLast) : ""),
  };
}

/**
 * Apply data masking to sensitive values without leaking raw values by default.
 */
export function createSecurityMaskDataTool(
  _adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_security_mask_data",
    title: "MySQL Data Masking",
    description:
      "Apply data masking to sensitive values (implementation for Community Edition).",
    group: "security",
    inputSchema: MaskDataSchemaBase,
    outputSchema: SecurityMaskDataOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext): Promise<unknown> => {
      try {
        const { value, type, keepFirst, keepLast, maskChar, includeOriginal } =
          MaskDataSchema.parse(params);
        const { masked, warning } = computeMaskedResult(
          value,
          type,
          keepFirst,
          keepLast,
          maskChar,
        );
        return Promise.resolve(
          withTokenEstimate({
            success: true,
            data: {
              ...(includeOriginal ? { original: value } : {}),
              masked,
              type,
              ...(warning ? { warning } : {}),
            },
          }),
        );
      } catch (error) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, {
            module: "security",
            tool: "mysql_security_mask_data",
          }),
        );
      }
    },
  };
}
