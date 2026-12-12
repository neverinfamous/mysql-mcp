// [BOUNDARY]: *SchemaBase exposes z.unknown().optional() for MCP alias visibility;
// *Schema strips aliases via copyWithoutAliases before .strict() validation.
import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";
import { copyWithoutAliases } from "../preprocess/core.js";

const AUDIT_CONFIG_STRIP_SET: ReadonlySet<string> = new Set(["key", "val", "config"]);
const AUDIT_INSIGHT_STRIP_SET: ReadonlySet<string> = new Set([
  "text", "message", "query", "sql", "name", "table",
]);
const AUDIT_LIST_STRIP_SET: ReadonlySet<string> = new Set(["name", "tableName", "table"]);
const AUDIT_RESTORE_STRIP_SET: ReadonlySet<string> = new Set([
  "file", "fileUrl", "id", "backupId", "backup",
  "table", "tableName", "target", "sql", "query",
  "withData", "data",
]);
const AUDIT_DIFF_STRIP_SET: ReadonlySet<string> = new Set([
  "file", "fileUrl", "id", "backupId", "backup",
  "table", "tableName", "target", "sql", "query", "name",
]);

function serializePrimitiveOnly(val: unknown): unknown {
  if (
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return String(val);
  }
  return val;
}

function parseStrictBoolInput(raw: unknown): unknown {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 1) return true;
    if (raw === 0) return false;
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "true" || trimmed === "1") return true;
    if (trimmed === "false" || trimmed === "0") return false;
  }
  return raw;
}

function isValidBackupExt(filename: string): boolean {
  return (
    filename === "" ||
    filename.endsWith(".gz") ||
    filename.endsWith(".json") ||
    filename.endsWith(".sql") ||
    filename.endsWith(".txt")
  );
}

export const ServerConfigSchemaBase = z.object({
  action: z
    .unknown()
    .optional()
    .describe("Whether to get or set the configuration value (get or set)."),
  setting: z.unknown().optional().describe("The setting to modify (e.g. logLevel)"),
  key: z.unknown().optional().describe("Alias for setting"),
  value: z
    .unknown()
    .optional()
    .describe("The new value for the setting (e.g., 'debug', 'info', 'warning')"),
  val: z.unknown().optional().describe("Alias for value"),
  config: z.unknown().optional().describe("Alias for setting/value pair"),
}).strict();

export const ServerConfigSchema = z
  .preprocess(
    (obj: unknown) => {
      if (obj === null || obj === undefined || typeof obj !== "object") {
        return { action: "get" };
      }
      const result = { ...toRecord(obj) };
      const configVal = result["config"];
      let actionVal = result["action"];
      let settingVal =
        result["setting"] ??
        result["key"] ??
        (typeof configVal === "object" && configVal !== null
          ? toRecord(configVal)["setting"]
          : undefined);

      let valueVal =
        result["value"] ??
        result["val"] ??
        (typeof configVal === "object" && configVal !== null
          ? toRecord(configVal)["value"]
          : undefined);

      if (typeof actionVal === "string") actionVal = actionVal.trim().toLowerCase();
      if (typeof settingVal === "string") settingVal = settingVal.trim();
      if (typeof valueVal === "string") valueVal = valueVal.trim();
      if (valueVal !== undefined && typeof valueVal !== "string") {
        valueVal = serializePrimitiveOnly(valueVal);
      }

      if (
        settingVal === undefined &&
        valueVal === undefined &&
        typeof configVal === "object" &&
        configVal !== null
      ) {
        const firstKey = Object.keys(configVal)[0];
        if (firstKey !== undefined) {
          settingVal = firstKey;
          const firstVal = toRecord(configVal)[firstKey];
          valueVal = serializePrimitiveOnly(firstVal);
        }
      }

      if (actionVal === undefined) {
        actionVal =
          valueVal !== undefined || configVal !== undefined ? "set" : "get";
      }

      const out = copyWithoutAliases(result, AUDIT_CONFIG_STRIP_SET);
      out["action"] = actionVal;
      if (settingVal !== undefined) out["setting"] = settingVal;
      if (valueVal !== undefined) out["value"] = valueVal;
      return out;
    },
    z.object({
      action: z.enum(["get", "set"]),
      setting: z.enum(["logLevel"]).optional(),
      value: z.string().max(64).optional(),
    }).strict(),
  )
  .refine(
    (data) =>
      data.action !== "get" || data.value === undefined,
    { error: "Cannot supply 'value' when action is 'get'" },
  )
  .refine(
    (data) =>
      data.action !== "set" ||
      (data.setting !== undefined && data.value !== undefined),
    { error: "setting and value are required for 'set' action" },
  );

export const AuditSearchSchemaBase = z
  .object({
    search: z
      .string()
      .max(1024)
      .optional()
      .describe("Fuzzy text search across tool, category, error, and args"),
    query: z.string().max(1024).optional().describe("Alias for search"),
    sql: z.string().max(1024).optional().describe("Alias for search"),
    tool: z.string().max(128).optional().describe("Filter by exact tool name"),
    category: z
      .string()
      .max(128)
      .optional()
      .describe("Filter by category (e.g. read, write, admin)"),
    success: z.boolean().optional().describe("Filter by success status"),
    requestId: z.string().max(128).optional().describe("Filter by exact request ID"),
    fromTimestamp: z.iso
      .datetime({
        offset: true,
        error: "Invalid date format. Must be a valid ISO 8601 string.",
      })
      .optional()
      .describe("Filter by start timestamp (ISO 8601)"),
    toTimestamp: z.iso
      .datetime({
        offset: true,
        error: "Invalid date format. Must be a valid ISO 8601 string.",
      })
      .optional()
      .describe("Filter by end timestamp (ISO 8601)"),
    limit: z.number().int().min(1).max(100).default(5).describe("Max results to return"),
    offset: z.number().int().min(0).default(0).describe("Pagination offset"),
  })
  .strict()
  .refine(
    (data) =>
      data.search !== undefined ||
      data.query !== undefined ||
      data.sql !== undefined ||
      data.tool !== undefined ||
      data.category !== undefined ||
      data.success !== undefined ||
      data.requestId !== undefined ||
      data.fromTimestamp !== undefined ||
      data.toTimestamp !== undefined,
    { error: "At least one filter is required" },
  );

export const AuditSearchSchema = z.preprocess((obj: unknown) => {
  if (obj === null || obj === undefined || typeof obj !== "object") return obj;
  const result = { ...toRecord(obj) };
  if (
    result["search"] === undefined &&
    (result["query"] !== undefined || result["sql"] !== undefined)
  ) {
    result["search"] = result["query"] ?? result["sql"];
  }
  for (const field of ["search", "query", "sql", "tool", "category"]) {
    const v = result[field];
    if (typeof v === "number" || typeof v === "boolean") {
      result[field] = String(v);
    }
  }
  if (typeof result["limit"] === "string") {
    const trimmed = result["limit"].trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num) && num >= 1) {
        result["limit"] = Math.min(100, num);
      }
    }
  } else if (
    typeof result["limit"] === "number" &&
    Number.isInteger(result["limit"]) &&
    result["limit"] >= 1
  ) {
    result["limit"] = Math.min(100, result["limit"]);
  }
  if (typeof result["offset"] === "string") {
    const trimmed = result["offset"].trim();
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num) && num >= 0) {
        result["offset"] = num;
      }
    }
  }
  if (typeof result["success"] === "string") {
    const s = result["success"].toLowerCase().trim();
    if (["true", "1", "yes", "y"].includes(s)) result["success"] = true;
    else if (["false", "0", "no", "n"].includes(s)) result["success"] = false;
  } else if (typeof result["success"] === "number") {
    if (result["success"] === 1) result["success"] = true;
    else if (result["success"] === 0) result["success"] = false;
  }
  for (const field of ["fromTimestamp", "toTimestamp"]) {
    const raw = result[field];
    if (typeof raw === "string" || typeof raw === "number") {
      const d = new Date(raw);
      if (!Number.isNaN(d.getTime())) result[field] = d.toISOString();
    }
  }
  return result;
}, AuditSearchSchemaBase);

export const AppendInsightSchemaBase = z.object({
  insight: z
    .unknown()
    .optional()
    .describe(
      "Business insight text to record. Note: Pass insight, not text or message.",
    ),
  text: z.unknown().optional().describe("Alias for insight"),
  message: z.unknown().optional().describe("Alias for insight"),
}).strict();

export const AppendInsightSchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      let insightVal =
        data["insight"] ??
        data["text"] ??
        data["message"] ??
        data["query"] ??
        data["sql"] ??
        data["name"] ??
        data["table"];
      if (
        insightVal !== undefined &&
        insightVal !== null &&
        typeof insightVal !== "string"
      ) {
        insightVal = serializePrimitiveOnly(insightVal);
      }
      if (typeof insightVal === "string") insightVal = insightVal.trim();
      const out = copyWithoutAliases(data, AUDIT_INSIGHT_STRIP_SET);
      if (insightVal !== undefined) out["insight"] = insightVal;
      return out;
    },
    z.object({ insight: z.string().max(4096).optional() }).strict(),
  )
  .transform((data) => ({ insight: data.insight ?? "" }))
  .refine((data) => data.insight !== "", {
    error: "insight (or text/message alias) is required",
  });

export const AuditListBackupsSchemaBase = z.object({
  limit: z.unknown().optional().describe("Max backups to return"),
  target: z
    .unknown()
    .optional()
    .describe("Filter by exact target object name (e.g. users)"),
  name: z.unknown().optional().describe("Alias for target"),
  tableName: z.unknown().optional().describe("Alias for target"),
  table: z.unknown().optional().describe("Alias for target"),
}).strict();

export const AuditListBackupsSchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      const rawLimit = data["limit"];
      const parsedLimit: unknown = coerceStrictInt(rawLimit);
      let target =
        data["target"] ?? data["name"] ?? data["tableName"] ?? data["table"];
      if (target !== undefined && target !== null && typeof target !== "string") {
        target = serializePrimitiveOnly(target);
      }
      const out = copyWithoutAliases(data, AUDIT_LIST_STRIP_SET);
      if (target !== undefined) out["target"] = target;
      if (parsedLimit !== undefined) out["limit"] = parsedLimit;
      return out;
    },
    z.object({
      limit: z.number().int().min(1).max(100).default(5),
      target: z.string().max(130).optional(),
    }).strict(),
  )
  .transform((data) => ({
    limit: data.limit,
    ...(data.target !== undefined ? { target: data.target } : {}),
  }));

export const AuditRestoreBackupSchemaBase = z.object({
  filename: z
    .string()
    .max(255)
    .optional()
    .describe("Snapshot filename to restore. Note: Pass filename, not table or target."),
  file: z.unknown().optional().describe("Alias for filename"),
  fileUrl: z.unknown().optional().describe("Alias for filename"),
  id: z.unknown().optional().describe("Alias for filename"),
  backupId: z.unknown().optional().describe("Alias for filename"),
  backup: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  table: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  tableName: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  target: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  sql: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  query: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  includeData: z
    .unknown()
    .optional()
    .describe("Execute INSERT data if present in snapshot"),
  withData: z.unknown().optional().describe("Alias for includeData"),
  data: z.unknown().optional().describe("Alias for includeData"),
  dryRun: z
    .unknown()
    .optional()
    .describe("Return the DDL/DML without executing it"),
}).strict();

export const AuditRestoreBackupSchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      const rawIncludeData =
        data["includeData"] ?? data["withData"] ?? data["data"];
      const rawDryRun = data["dryRun"];
      let filename =
        data["filename"] ??
        data["file"] ??
        data["fileUrl"] ??
        data["id"] ??
        data["backupId"] ??
        data["backup"] ??
        data["table"] ??
        data["tableName"] ??
        data["target"] ??
        data["sql"] ??
        data["query"];
      if (
        filename !== undefined &&
        filename !== null &&
        typeof filename !== "string"
      ) {
        filename = serializePrimitiveOnly(filename);
      }
      const out = copyWithoutAliases(data, AUDIT_RESTORE_STRIP_SET);
      if (filename !== undefined) out["filename"] = filename;
      if (rawIncludeData !== undefined) out["includeData"] = parseStrictBoolInput(rawIncludeData);
      if (rawDryRun !== undefined) out["dryRun"] = parseStrictBoolInput(rawDryRun);
      return out;
    },
    z.object({
      filename: z.string().max(255).optional(),
      includeData: z.boolean().default(false),
      dryRun: z.boolean().default(false),
    }).strict(),
  )
  .transform((data) => ({
    filename: data.filename ?? "",
    includeData: data.includeData,
    dryRun: data.dryRun,
  }))
  .refine((data) => data.filename !== "", {
    error: "filename (or file/fileUrl alias) is required",
  })
  .refine((data) => isValidBackupExt(data.filename), {
    error:
      "'filename' must be a valid snapshot file (ending in .snapshot.json.gz). You provided a target or table name. Please use mysql_audit_list_backups to get the exact filename.",
  });

export const AuditDiffBackupSchemaBase = z.object({
  filename: z
    .unknown()
    .optional()
    .describe(
      "Snapshot filename to compare against current schema. Note: Pass filename, not table or target.",
    ),
  file: z.unknown().optional().describe("Alias for filename"),
  fileUrl: z.unknown().optional().describe("Alias for filename"),
  id: z.unknown().optional().describe("Alias for filename"),
  backupId: z.unknown().optional().describe("Alias for filename"),
  backup: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  table: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  tableName: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  target: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  sql: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  query: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
  name: z.unknown().optional().describe("Alias for filename (anti-hallucination)"),
}).strict();

export const AuditDiffBackupSchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      let filename =
        data["filename"] ??
        data["file"] ??
        data["fileUrl"] ??
        data["id"] ??
        data["backupId"] ??
        data["backup"] ??
        data["table"] ??
        data["tableName"] ??
        data["target"] ??
        data["sql"] ??
        data["query"] ??
        data["name"];
      if (typeof filename === "number" || typeof filename === "boolean") {
        filename = String(filename);
      }
      const out = copyWithoutAliases(data, AUDIT_DIFF_STRIP_SET);
      if (filename !== undefined) out["filename"] = filename;
      return out;
    },
    z.object({ filename: z.string().max(255).optional() }).strict(),
  )
  .transform((data) => ({ filename: data.filename ?? "" }))
  .refine((data) => data.filename !== "", {
    error: "filename (or file/fileUrl alias) is required",
  })
  .refine((data) => isValidBackupExt(data.filename), {
    error:
      "'filename' must be a valid snapshot file (ending in .snapshot.json.gz). You provided a target or table name. Please use mysql_audit_list_backups to get the exact filename.",
  });
