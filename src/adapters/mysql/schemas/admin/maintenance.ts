import { z } from "zod";
import { preprocessAdminTableParams } from "../preprocess-utils.js";
import { toRecord } from "../../../../utils/type-guards.js";

function coerceBoolFields(
  obj: unknown,
  fields: readonly string[],
): unknown {
  const data = preprocessAdminTableParams(obj);
  if (typeof data !== "object" || data === null) return data;
  const record = toRecord(data);
  for (const field of fields) {
    const val = record[field];
    if (typeof val === "string") {
      if (val === "true" || val === "1") record[field] = true;
      else if (val === "false" || val === "0") record[field] = false;
    } else if (typeof val === "number") {
      record[field] = val === 1;
    }
  }
  return record;
}

function parseStrictIntValue(val: unknown): number {
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    return Number(trimmed);
  }
  return NaN;
}

// --- OptimizeTable ---
export const OptimizeTableSchemaBase = z.object({
  tables: z.unknown().optional().describe("Table names to optimize"),
  table: z.unknown().optional().describe("Single table name (alias for tables)"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  local: z.unknown().optional().describe("Write to binlog using LOCAL"),
  no_write_to_binlog: z.unknown().optional().describe("Alias for local"),
});

export const OptimizeTableSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["local", "no_write_to_binlog"]),
    z.object({
      tables: z.array(z.string()).optional(),
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      local: z.boolean().optional(),
      no_write_to_binlog: z.boolean().optional(),
    }),
  )
  .transform((data) => ({
    tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
    local: data.local ?? data.no_write_to_binlog,
  }))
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
});

export const AnalyzeTableSchema = z
  .preprocess(
    (obj) =>
      coerceBoolFields(obj, [
        "local",
        "no_write_to_binlog",
        "update_histograms",
      ]),
    z.object({
      tables: z.array(z.string()).optional(),
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      local: z.boolean().optional(),
      no_write_to_binlog: z.boolean().optional(),
      update_histograms: z.boolean().optional(),
    }),
  )
  .transform((data) => ({
    tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
    local: data.local ?? data.no_write_to_binlog,
    update_histograms: data.update_histograms,
  }))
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
});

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
      tables: z.array(z.string()).optional(),
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      option: z
        .enum(["QUICK", "FAST", "MEDIUM", "EXTENDED", "CHANGED"])
        .optional(),
    }),
  )
  .transform((data) => ({
    tables: (data.tables ?? []).filter((t) => t.trim().length > 0),
    option: data.option,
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
});

export const RepairTableSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["quick"]),
    z.object({
      tables: z.array(z.string()).optional(),
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      quick: z.boolean().optional().default(false),
    }),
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
});

export const FlushTablesSchema = z
  .preprocess(
    (obj) => coerceBoolFields(obj, ["withReadLock", "forExport"]),
    z.object({
      tables: z.array(z.string()).optional(),
      table: z.string().optional(),
      tableName: z.string().optional(),
      name: z.string().optional(),
      withReadLock: z.boolean().optional(),
      forExport: z.boolean().optional(),
    }),
  )
  .transform((data) => ({
    tables: data.tables
      ? data.tables.filter((t) => t.trim().length > 0)
      : undefined,
    withReadLock: data.withReadLock ?? false,
    forExport: data.forExport ?? false,
  }))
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
});

export const KillQuerySchema = z
  .preprocess(
    (obj: unknown) => {
      if (typeof obj !== "object" || obj === null) return obj;
      const data = { ...toRecord(obj) };
      const conn = data["connection"];
      if (typeof conn === "string") {
        if (conn === "true" || conn === "1") data["connection"] = true;
        else if (conn === "false" || conn === "0") data["connection"] = false;
      } else if (typeof conn === "number") {
        data["connection"] = conn === 1;
      }
      return data;
    },
    z.object({
      processId: z.unknown().optional(),
      id: z.unknown().optional(),
      connectionId: z.unknown().optional(),
      connection: z.boolean().optional().default(false),
    }),
  )
  .transform((data) => ({
    processId: data.processId ?? data.id ?? data.connectionId,
    connection: data.connection,
  }))
  .refine(
    (data) => {
      const n = parseStrictIntValue(data.processId);
      return Number.isInteger(n) && n > 0;
    },
    {
      message:
        "processId (or id alias) is required and must be a valid positive integer",
    },
  )
  .transform((data) => ({
    processId: Number(data.processId),
    connection: data.connection,
  }));
