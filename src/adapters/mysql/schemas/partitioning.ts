import { z } from "zod";
import {
  preprocessTableParams,
  safePreprocessCsvSplit,
  safePreprocessJsonParse,
} from "./preprocess-utils.js";
import { BaseOutputSchema } from "./output-schemas.js";
import { toRecord } from "../../../utils/type-guards.js";

// =============================================================================
// Partitioning Schemas
// =============================================================================

// --- PartitionInfo ---
export const PartitionInfoSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  database: z.string().max(64).optional().describe("Database name"),
  summary: z
    .boolean()
    .optional()
    .describe(
      "If true, returns a lighter payload without column details (default: true)",
    ),
}).strict();

export const PartitionInfoSchema = z
  .preprocess(
    (val) => {
      const res = preprocessTableParams(val);
      if (typeof res === "object" && res !== null) {
        Reflect.deleteProperty(res, "tbl");
        Reflect.deleteProperty(res, "table_name");
      }
      return res;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      summary: z.boolean().optional().default(true),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    ...(data.database !== undefined ? { database: data.database } : {}),
    summary: data.summary,
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  });

// --- AddPartition ---
export const AddPartitionSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  database: z.string().max(64).optional().describe("Database name"),
  partitionName: z.string().max(64).optional().describe("New partition name"),
  partition: z.string().max(64).optional().describe("Alias for partitionName"),
  partitionType: z
    .enum(["RANGE", "LIST", "HASH", "KEY", "RANGE COLUMNS", "LIST COLUMNS"])
    .optional()
    .describe("Partition type"),
  type: z.string().max(32).optional().describe("Alias for partitionType"),
  value: z
    .string()
    .max(1024)
    .optional()
    .describe(
      'Partition boundary value only (or sql/expression alias) - e.g., "2024" for RANGE, "1,2,3" for LIST, "4" for HASH/KEY partitions count. Do NOT include "LESS THAN" or "VALUES IN" keywords.',
    ),
  sql: z.string().max(1024).optional().describe("Alias for value"),
  expression: z.string().max(1024).optional().describe("Alias for value"),
  definition: z.string().max(1024).optional().describe("Alias for value"),
}).strict();

export const AddPartitionSchema = z
  .preprocess(
    (val) => {
      const v = preprocessTableParams(val);
      if (typeof v === "object" && v !== null) {
        const obj = toRecord(v);
        if (typeof obj["partitionType"] === "string") {
          obj["partitionType"] = obj["partitionType"].toUpperCase();
        } else if (obj["partitionType"] === undefined && typeof obj["type"] === "string") {
          obj["partitionType"] = obj["type"].toUpperCase();
        }
        
        if (obj["partitionName"] === undefined) {
          if (obj["partition"] !== undefined) obj["partitionName"] = obj["partition"];
        }

        if (obj["value"] === undefined) {
          if (obj["sql"] !== undefined) obj["value"] = obj["sql"];
          else if (obj["expression"] !== undefined) obj["value"] = obj["expression"];
          else if (obj["definition"] !== undefined) obj["value"] = obj["definition"];
        }

        if (typeof obj["value"] === "string") {
          let valStr = obj["value"].trim();
          valStr = valStr.replace(/^(?:VALUES\s+)?(?:LESS\s+THAN|IN)\s*/i, "").trim();
          if (valStr.startsWith("(") && valStr.endsWith(")")) {
            valStr = valStr.substring(1, valStr.length - 1).trim();
          }
          obj["value"] = valStr;
        }
        for (const alias of ["tbl", "table_name", "type", "partition", "sql", "expression", "definition"]) {
          Reflect.deleteProperty(obj, alias);
        }
      }
      return v;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      partitionName: z.string().max(64).optional(),
      partitionType: z
        .enum(["RANGE", "LIST", "HASH", "KEY", "RANGE COLUMNS", "LIST COLUMNS"])
        .optional(),
      value: z.string().max(1024).optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    ...(data.database !== undefined ? { database: data.database } : {}),
    partitionName: data.partitionName ?? "",
    ...(data.partitionType !== undefined ? { partitionType: data.partitionType } : {}),
    value: data.value ?? "",
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.partitionName !== "", {
    message: "partitionName is required",
  })
  .refine((data) => data.value !== "", {
    message: "value is required",
  });

// --- DropPartition ---
export const DropPartitionSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  database: z.string().max(64).optional().describe("Database name"),
  partitionName: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Partition name(s) to drop. Can be a comma-separated string or array."),
  partition: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Alias for partitionName"),
  partitions: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Alias for partitionName"),
}).strict();

export const DropPartitionSchema = z
  .preprocess(
    (val) => {
      const v = preprocessTableParams(val);
      if (typeof v === "object" && v !== null) {
        const obj = toRecord(v);
        if (
          obj["partitionName"] === undefined
        ) {
          if (obj["partition"] !== undefined) obj["partitionName"] = obj["partition"];
          else if (obj["partitions"] !== undefined) obj["partitionName"] = obj["partitions"];
          else if (obj["name"] !== undefined && obj["table"] !== obj["name"]) obj["partitionName"] = obj["name"];
        }

        if (typeof obj["partitionName"] === "string") {
          const partStr = obj["partitionName"];
          try {
            const parsed: unknown = safePreprocessJsonParse(partStr);
            obj["partitionName"] = Array.isArray(parsed)
              ? Array.from<unknown>(parsed)
              : [parsed];
          } catch {
            obj["partitionName"] = safePreprocessCsvSplit(partStr)
              .filter((s) => s !== "");
          }
        }
        for (const alias of ["tbl", "table_name", "partition", "partitions"]) {
          Reflect.deleteProperty(obj, alias);
        }
      }
      return v;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      partitionName: z.array(z.string().max(64)).max(200).optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    ...(data.database !== undefined ? { database: data.database } : {}),
    partitionName: data.partitionName ?? [],
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.partitionName.length > 0, {
    message: "partitionName (or partition alias) is required",
  });

// --- ReorganizePartition ---
export const ReorganizePartitionSchemaBase = z.object({
  table: z.string().max(130).optional().describe("Table name"),
  tableName: z.string().max(130).optional().describe("Alias for table"),
  name: z.string().max(130).optional().describe("Alias for table"),
  database: z.string().max(64).optional().describe("Database name"),
  fromPartitions: z
    .union([z.string().max(2048), z.array(z.string().max(64)).max(200)])
    .optional()
    .describe("Source partition names. If passing a string, use a comma-separated list."),
  partitions: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Alias for fromPartitions"),
  from: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Alias for fromPartitions"),
  sourcePartitions: z.union([z.string().max(2048), z.array(z.string().max(64)).max(200)]).optional().describe("Alias for fromPartitions"),
  partitionType: z
    .enum(["RANGE", "LIST", "RANGE COLUMNS", "LIST COLUMNS"])
    .optional()
    .describe(
      "Partition type (RANGE, LIST, RANGE COLUMNS, LIST COLUMNS). HASH/KEY partitions cannot be reorganized.",
    ),
  type: z.string().max(32).optional().describe("Alias for partitionType"),
  toPartitions: z
    .union([
      z.string().max(16_384),
      z.array(
        z.object({
          name: z.string().max(64).describe("New partition name"),
          value: z
            .string()
            .max(1024)
            .describe(
              'Partition boundary value only - e.g., "2024" for RANGE, "1,2,3" for LIST. Do NOT include "LESS THAN" or "VALUES IN" keywords.',
            ),
        }).strict(),
      ).max(200)
    ])
    .optional()
    .describe("Array of new partition definitions. MUST be an array of objects: [{ name: 'p1', value: '2024' }]"),
  into: z.unknown().optional().describe("Alias for toPartitions"),
  intoPartitions: z.unknown().optional().describe("Alias for toPartitions"),
  newPartitions: z.unknown().optional().describe("Alias for toPartitions"),
  to: z.unknown().optional().describe("Alias for toPartitions"),
}).strict();

export const ReorganizePartitionSchema = z
  .preprocess(
    (val) => {
      const v = preprocessTableParams(val);
      if (typeof v === "object" && v !== null) {
        const obj = toRecord(v);
        if (typeof obj["partitionType"] === "string") {
          obj["partitionType"] = obj["partitionType"].toUpperCase();
        } else if (obj["partitionType"] === undefined && typeof obj["type"] === "string") {
          obj["partitionType"] = obj["type"].toUpperCase();
        }
        
        if (obj["fromPartitions"] === undefined) {
          if (obj["partitions"] !== undefined) obj["fromPartitions"] = obj["partitions"];
          else if (obj["from"] !== undefined) obj["fromPartitions"] = obj["from"];
          else if (obj["sourcePartitions"] !== undefined) obj["fromPartitions"] = obj["sourcePartitions"];
        }
        
        if (obj["toPartitions"] === undefined) {
          if (obj["into"] !== undefined) obj["toPartitions"] = obj["into"];
          else if (obj["intoPartitions"] !== undefined) obj["toPartitions"] = obj["intoPartitions"];
          else if (obj["newPartitions"] !== undefined) obj["toPartitions"] = obj["newPartitions"];
          else if (obj["to"] !== undefined) obj["toPartitions"] = obj["to"];
        }
        
        if (typeof obj["toPartitions"] === "object" && obj["toPartitions"] !== null && !Array.isArray(obj["toPartitions"])) {
          obj["toPartitions"] = [obj["toPartitions"]];
        } else if (typeof obj["toPartitions"] === "string") {
          const toStr = obj["toPartitions"];
          try {
            const parsed: unknown = safePreprocessJsonParse(toStr);
            obj["toPartitions"] = Array.isArray(parsed)
              ? Array.from<unknown>(parsed)
              : [parsed];
          } catch {
            obj["toPartitions"] = safePreprocessCsvSplit(toStr)
              .map((s) => ({ name: s, value: "" }));
          }
        }
        
        if (typeof obj["fromPartitions"] === "string") {
          const fromStr = obj["fromPartitions"];
          try {
            const parsed: unknown = safePreprocessJsonParse(fromStr);
            obj["fromPartitions"] = Array.isArray(parsed)
              ? Array.from<unknown>(parsed)
              : [parsed];
          } catch {
            obj["fromPartitions"] = safePreprocessCsvSplit(fromStr);
          }
        }
        
        if (Array.isArray(obj["toPartitions"])) {
          obj["toPartitions"] = obj["toPartitions"].map((p: unknown) => {
            if (p !== null && typeof p === "object" && "value" in p && typeof p.value === "string") {
              let valStr = p.value.trim();
              valStr = valStr.replace(/^(?:VALUES\s+)?(?:LESS\s+THAN|IN)\s*/i, "").trim();
              if (valStr.startsWith("(") && valStr.endsWith(")")) {
                valStr = valStr.substring(1, valStr.length - 1).trim();
              }
              return { ...p, value: valStr };
            }
            return p;
          });
        }
        for (const alias of [
          "tbl", "table_name", "type", "partitions", "from",
          "sourcePartitions", "into", "intoPartitions", "newPartitions", "to",
        ]) {
          Reflect.deleteProperty(obj, alias);
        }
      }
      return v;
    },
    z.object({
      table: z.string().max(130).optional(),
      tableName: z.string().max(130).optional(),
      name: z.string().max(130).optional(),
      database: z.string().max(64).optional(),
      fromPartitions: z.array(z.string().max(64)).max(200).optional(),
      partitionType: z
        .enum(["RANGE", "LIST", "RANGE COLUMNS", "LIST COLUMNS"])
        .optional(),
      toPartitions: z
        .array(
          z.object({
            name: z.string().max(64),
            value: z.string().max(1024),
          }).strict(),
        )
        .max(200)
        .optional(),
    }).strict(),
  )
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    ...(data.database !== undefined ? { database: data.database } : {}),
    fromPartitions: data.fromPartitions ?? [],
    ...(data.partitionType !== undefined ? { partitionType: data.partitionType } : {}),
    toPartitions: data.toPartitions ?? [],
  }))
  .refine((data) => data.table !== "", {
    message: "table (or tableName/name alias) is required",
  })
  .refine((data) => data.fromPartitions.length > 0, {
    message: "fromPartitions is required",
  })
  .refine((data) => data.toPartitions.length > 0, {
    message: "toPartitions is required",
  })
  .refine(
    (data) => data.toPartitions.every((p) => p.name !== "" && p.value !== ""),
    {
      message:
        "Each partition in toPartitions must be an object with a non-empty 'name' and 'value' (e.g. [{ name: 'p1', value: '2025' }])",
    }
  );

export const PartitionInfoOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    partitioned: z.boolean(),
    method: z.unknown().optional(),
    expression: z.unknown().optional(),
    partitions: z.array(z.record(z.string(), z.unknown())).optional(),
  }).loose().optional(),
});

export const AddPartitionOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    partitionName: z.string(),
  }).loose().optional(),
});

export const DropPartitionOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    partitionName: z.union([z.string(), z.array(z.string())]),
    warning: z.string().optional(),
  }).loose().optional(),
});

export const ReorganizePartitionOutputSchema = BaseOutputSchema.extend({
  data: z.object({
    table: z.string(),
    fromPartitions: z.array(z.string()),
    toPartitions: z.array(z.string()),
  }).loose().optional(),
});
