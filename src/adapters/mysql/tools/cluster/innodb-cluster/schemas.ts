import { toRecord } from "../../../../../utils/type-guards.js";
import { z } from "zod";

export const LimitSchemaBase = z.object({
  limit: z
    .number()
    .int("Expected positive integer")
    .positive("Expected positive integer")
    .optional()
    .default(100),
}).strict();

export const LimitSchema = z.preprocess((val) => {
  if (typeof val === "number") {
    return { limit: val };
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num)) return { limit: num };
    }
  }
  if (val !== null && typeof val === "object") {
    const v = toRecord(val);
    let newLimit = v["limit"];
    if (typeof newLimit === "string") {
      const trimmed = newLimit.trim();
      if (/^[1-9]\d*$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isSafeInteger(num)) newLimit = num;
      }
    }
    if (newLimit === undefined && "count" in v) {
      newLimit = v["count"];
    }

    const cleaned: Record<string, unknown> = { ...v };
    delete cleaned["count"];
    cleaned["limit"] = newLimit;

    return cleaned;
  }
  return val;
}, LimitSchemaBase.strict());
