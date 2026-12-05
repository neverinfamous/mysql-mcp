import { z } from "zod";
import { preprocessAdminTableParams } from "../preprocess-utils.js";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictBoolean, coerceStrictInt } from "../../../../utils/validators.js";

function coerceBoolFields(
  obj: unknown,
  fields: readonly string[],
): unknown {
  const data = preprocessAdminTableParams(obj);
  if (typeof data !== "object" || data === null) return data;
  const record = toRecord(data);
  for (const field of fields) {
    if (record[field] !== undefined) {
      record[field] = coerceStrictBoolean(record[field], true);
    }
  }
  return record;
}

// --- OptimizeTable ---
export const OptimizeTableSchemaBase = z.object({
  tables: z.unknown().optional().describe("Table names to optimize"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  local: z.unknown().optional().describe("Write to binlog using LOCAL"),
  no_write_to_binlog: z.unknown().optional().describe("Alias for local"),
}).strict();

export const OptimizeTableSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["local", "no_write_to_binlog"]),
    z.object({
      tables: z.array(z.string().max(130)).max(200).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      local: z.boolean().optional(),
      no_write_to_binlog: z.boolean().optional(),
    }).strict(),
  )
  .transform((data) => {
    const local = data.local ?? data.no_write_to_binlog;
    return {
      tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
      ...(local !== undefined ? { local } : {}),
    };
  })
  .refine((data) => data.tables.length > 0, {
    message: "tables (or table/tableName/name alias) is required",
  });

// --- AnalyzeTable ---
export const AnalyzeTableSchemaBase = z.object({
  tables: z.unknown().optional().describe("Table names to analyze"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  local: z.unknown().optional().describe("Write to binlog using LOCAL"),
  no_write_to_binlog: z.unknown().optional().describe("Alias for local"),
  update_histograms: z
    .unknown()
    .optional()
    .describe("Update histograms instead of index statistics"),
}).strict();

export const AnalyzeTableSchema = z
  .preprocess(
    (obj) =>
      coerceBoolFields(obj, [
        "local",
        "no_write_to_binlog",
        "update_histograms",
      ]),
    z.object({
      tables: z.array(z.string().max(130)).max(200).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      local: z.boolean().optional(),
      no_write_to_binlog: z.boolean().optional(),
      update_histograms: z.boolean().optional(),
    }).strict(),
  )
  .transform((data) => {
    const local = data.local ?? data.no_write_to_binlog;
    return {
      tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
      ...(local !== undefined ? { local } : {}),
      ...(data.update_histograms !== undefined
        ? { update_histograms: data.update_histograms }
        : {}),
    };
  })
  .refine((data) => data.tables.length > 0, {
    message: "tables (or table/tableName/name alias) is required",
  });

// --- CheckTable ---
export const CheckTableSchemaBase = z.object({
  tables: z.unknown().optional().describe("Table names to check"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  option: z
    .unknown()
    .optional()
    .describe("Check option (e.g. QUICK, FAST, MEDIUM, EXTENDED, CHANGED)"),
}).strict();

export const CheckTableSchema = z
  .preprocess(
    (obj: unknown) => {
      const data = preprocessAdminTableParams(obj);
      if (typeof data === "object" && data !== null) {
        const record = toRecord(data);
        if (typeof record["option"] === "string") {
          record["option"] = record["option"].toUpperCase().trim();
        }
      }
      return data;
    },
    z.object({
      tables: z.array(z.string().max(130)).max(200).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      option: z
        .enum(["QUICK", "FAST", "MEDIUM", "EXTENDED", "CHANGED"])
        .optional(),
    }).strict(),
  )
  .transform((data) => ({
    tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
    ...(data.option !== undefined ? { option: data.option } : {}),
  }))
  .refine((data) => data.tables.length > 0, {
    message: "tables (or table/tableName/name alias) is required",
  });

// --- RepairTable ---
export const RepairTableSchemaBase = z.object({
  tables: z.unknown().optional().describe("Table names to repair"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  quick: z.unknown().optional().describe("Quick repair (MyISAM only)"),
}).strict();

export const RepairTableSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["quick"]),
    z.object({
      tables: z.array(z.string().max(130)).max(200).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      quick: z.boolean().optional().default(false),
    }).strict(),
  )
  .transform((data) => ({
    tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
    quick: data.quick,
  }))
  .refine((data) => data.tables.length > 0, {
    message: "tables (or table/tableName/name alias) is required",
  });

// --- FlushTables ---
export const FlushTablesSchemaBase = z.object({
  tables: z
    .unknown()
    .optional()
    .describe("Specific tables to flush (empty for all)"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  withReadLock: z
    .unknown()
    .optional()
    .describe("Acquire read lock (WITH READ LOCK)"),
  forExport: z
    .unknown()
    .optional()
    .describe("Flush for export (FOR EXPORT)"),
}).strict();

export const FlushTablesSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["withReadLock", "forExport"]),
    z.object({
      tables: z.array(z.string().max(130)).max(200).optional(),
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      withReadLock: z.boolean().optional(),
      forExport: z.boolean().optional(),
    }).strict(),
  )
  .transform((data) => {
    const tables = data.tables
      ? data.tables.filter((t) => t.trim().length > 0)
      : undefined;
    return {
      ...(tables !== undefined ? { tables } : {}),
      withReadLock: data.withReadLock ?? false,
      forExport: data.forExport ?? false,
    };
  })
  .refine((data) => !(data.withReadLock && data.forExport), {
    message: "Cannot specify both withReadLock and forExport",
  })
  .refine((data) => data.tables === undefined || data.tables.length > 0, {
    message: "If tables array is provided, it must not be empty",
  })
  .refine((data) => !data.forExport || (data.tables && data.tables.length > 0), {
    message: "FOR EXPORT requires at least one table to be specified",
  });

// --- KillQuery ---
export const KillQuerySchemaBase = z.object({
  processId: z.unknown().optional().describe("Process ID to kill"),
  id: z.unknown().optional().describe("Alias for process ID to kill"),
  connectionId: z.unknown().optional().describe("Alias for process ID to kill"),
  connection: z
    .unknown()
    .optional()
    .describe("Kill connection instead of query"),
}).strict();

export const KillQuerySchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      const pid = data["processId"] ?? data["id"] ?? data["connectionId"];
      Reflect.deleteProperty(data, "id");
      Reflect.deleteProperty(data, "connectionId");
      if (pid !== undefined) {
        data["processId"] = pid;
      } else {
        Reflect.deleteProperty(data, "processId");
      }
      if (data["connection"] !== undefined) {
        data["connection"] = coerceStrictBoolean(data["connection"], true);
      }
      return data;
    },
    z.object({
      processId: z.unknown().optional(),
      connection: z.boolean().optional().default(false),
    }).strict(),
  )
  .transform((data) => ({
    processId: data.processId,
    connection: data.connection,
  }))
  .refine(
    (data) => {
      const n = coerceStrictInt(data.processId);
      return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
    },
    {
      message:
        "processId (or id alias) is required and must be a valid positive integer",
    },
  )
  .transform((data) => ({
    processId: Number(coerceStrictInt(data.processId)),
    connection: data.connection,
  }));
