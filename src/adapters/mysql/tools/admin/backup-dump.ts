/**
 * MySQL Admin Tools - Dump and Restore
 *
 * Tools for generating mysqldump and mysql restore commands.
 */

import { toRecord } from "../../../../utils/type-guards.js";
import { copyWithoutAliases } from "../../schemas/preprocess/core.js";
import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  CreateDumpOutputSchema,
  RestoreDumpOutputSchema,
} from "../../schemas/index.js";
import { READ_ONLY, IDEMPOTENT } from "../../../../utils/annotations.js";
import { coerceStrictBoolean } from "../../../../utils/validators.js";
import {
  escapeSinglePercent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";

function quotePosixDouble(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")}"`;
}

const CREATE_DUMP_STRIP_SET: ReadonlySet<string> = new Set([
  "db", "dbName", "schema", "schemaName",
  "table", "tableName", "name",
  "no_data", "schemaOnly", "schema_only", "single_transaction",
]);
const RESTORE_DUMP_STRIP_SET: ReadonlySet<string> = new Set([
  "db", "dbName", "schema", "schemaName",
  "file", "path", "filepath", "dumpFile", "dump_file",
]);

function coerceScalarToString(value: unknown): unknown {
  return typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
    ? String(value)
    : value;
}

function preprocessCreateDumpInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const res = { ...toRecord(input) };
  if (res["database"] === undefined) {
    const dbAlias = res["db"] ?? res["dbName"] ?? res["schema"] ?? res["schemaName"];
    if (dbAlias !== undefined) res["database"] = dbAlias;
  }
  if (res["database"] !== undefined && typeof res["database"] !== "string") {
    res["database"] = coerceScalarToString(res["database"]);
  }
  const aliasVal = res["table"] ?? res["tableName"] ?? res["name"];
  if (res["tables"] === undefined && aliasVal !== undefined) {
    res["tables"] = Array.isArray(aliasVal) ? aliasVal : [aliasVal];
  }
  if (
    typeof res["tables"] === "string" ||
    typeof res["tables"] === "number" ||
    typeof res["tables"] === "boolean"
  ) {
    res["tables"] = [String(res["tables"])];
  } else if (Array.isArray(res["tables"])) {
    res["tables"] = res["tables"].map(String);
  }
  if (res["noData"] === undefined) {
    const ndAlias = res["no_data"] ?? res["schemaOnly"] ?? res["schema_only"];
    if (ndAlias !== undefined) res["noData"] = ndAlias;
  }

  if (res["singleTransaction"] === undefined && res["single_transaction"] !== undefined) {
    res["singleTransaction"] = res["single_transaction"];
  }
  if (res["noData"] !== undefined) {
    res["noData"] = coerceStrictBoolean(res["noData"], true);
  }
  if (res["singleTransaction"] !== undefined) {
    res["singleTransaction"] = coerceStrictBoolean(res["singleTransaction"], true);
  }
  return copyWithoutAliases(res, CREATE_DUMP_STRIP_SET);
}

function preprocessRestoreDumpInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const v = toRecord(input);
  const res = copyWithoutAliases(v, RESTORE_DUMP_STRIP_SET);
  if (res["database"] === undefined) {
    const dbAlias = v["db"] ?? v["dbName"] ?? v["schema"] ?? v["schemaName"];
    if (dbAlias !== undefined) res["database"] = dbAlias;
  }
  if (res["database"] !== undefined && typeof res["database"] !== "string") {
    res["database"] = coerceScalarToString(res["database"]);
  }
  if (res["filename"] === undefined) {
    const fnAlias =
      v["file"] ??
      v["path"] ??
      v["filepath"] ??
      v["dumpFile"] ??
      v["dump_file"];
    if (fnAlias !== undefined) res["filename"] = fnAlias;
  }
  if (res["filename"] !== undefined && typeof res["filename"] !== "string") {
    res["filename"] = coerceScalarToString(res["filename"]);
  }
  return res;
}

const CreateDumpSchemaBase = z.object({
  database: z.string().max(64).optional().describe("Database name"),
  db: z.string().max(64).optional().describe("Alias for database"),
  dbName: z.string().max(64).optional().describe("Alias for database"),
  schema: z.string().max(64).optional().describe("Alias for database"),
  schemaName: z.string().max(64).optional().describe("Alias for database"),
  tables: z
    .union([z.string().max(130), z.array(z.string().max(130)).max(500)])
    .optional()
    .describe("Specific tables to dump"),
  table: z
    .union([z.string().max(130), z.array(z.string().max(130)).max(500)])
    .optional()
    .describe("Alias for tables"),
  tableName: z
    .union([z.string().max(130), z.array(z.string().max(130)).max(500)])
    .optional()
    .describe("Alias for tables"),
  name: z
    .union([z.string().max(130), z.array(z.string().max(130)).max(500)])
    .optional()
    .describe("Alias for tables"),
  noData: z
    .union([z.boolean(), z.string().max(16), z.number()])
    .optional()
    .describe("Schema only, no data"),
  no_data: z.union([z.boolean(), z.string().max(16), z.number()]).optional().describe("Alias for noData"),
  schemaOnly: z.union([z.boolean(), z.string().max(16), z.number()]).optional().describe("Alias for noData"),
  schema_only: z.union([z.boolean(), z.string().max(16), z.number()]).optional().describe("Alias for noData"),
  singleTransaction: z
    .union([z.boolean(), z.string().max(16), z.number()])
    .optional()
    .describe("Use single transaction for dump (no locking)"),
  single_transaction: z
    .union([z.boolean(), z.string().max(16), z.number()])
    .optional()
    .describe("Alias for singleTransaction"),
}).strict();

const CreateDumpSchema = z
  .preprocess(
    preprocessCreateDumpInput,
    z.object({
      database: z.string().max(64).optional(),
      tables: z
        .array(z.string().max(130))
        .max(500)
        .min(1, "Tables array cannot be empty if provided")
        .optional(),
      noData: z.boolean().optional().default(false),
      singleTransaction: z.boolean().optional().default(false),
    }).strict(),
  )
  .transform((data) => ({
    database: data.database ?? "",
    ...(data.tables !== undefined ? { tables: data.tables } : {}),
    noData: data.noData,
    singleTransaction: data.singleTransaction,
  }))
  .refine((data) => data.database !== "", {
    error: "database (or db/schema alias) is required",
  });

const RestoreDumpSchemaBase = z.object({
  database: z.string().max(64).optional().describe("Target database"),
  db: z.string().max(64).optional().describe("Alias for database"),
  dbName: z.string().max(64).optional().describe("Alias for database"),
  schema: z.string().max(64).optional().describe("Alias for database"),
  schemaName: z.string().max(64).optional().describe("Alias for database"),
  filename: z.string().max(512).optional().describe("Dump file to restore"),
  file: z.string().max(512).optional().describe("Alias for filename"),
  path: z.string().max(512).optional().describe("Alias for filename"),
  filepath: z.string().max(512).optional().describe("Alias for filename"),
  dumpFile: z.string().max(512).optional().describe("Alias for filename"),
  dump_file: z.string().max(512).optional().describe("Alias for filename"),
}).strict();

const RestoreDumpSchema = z
  .preprocess(
    preprocessRestoreDumpInput,
    z.object({
      database: z.string().max(64).optional(),
      filename: z.string().max(512).optional(),
    }).strict(),
  )
  .transform((data) => ({
    database: data.database ?? "",
    filename: data.filename ?? "",
  }))
  .refine((data) => data.database !== "", {
    error: "database (or db/schema alias) is required",
  })
  .refine((data) => data.filename !== "", {
    error: "filename (or file/path alias) is required",
  });

async function verifyDatabaseExists(
  adapter: MySQLAdapter,
  database: string,
): Promise<unknown> {
  try {
    const dbCheck = await adapter.executeReadQuery(
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [database],
    );
    if (!dbCheck.rows || dbCheck.rows.length === 0) {
      return withTokenEstimate({
        success: false,
        error: escapeSinglePercent(sanitizeLogText(`Database '${database}' does not exist.`)),
        code: "DATABASE_NOT_FOUND",
        category: "resource",
        suggestion: "Database does not exist.",
        recoverable: false,
      });
    }
    return null;
  } catch (dbErr) {
    return formatHandlerErrorResponse(dbErr);
  }
}

async function verifyTablesExist(
  adapter: MySQLAdapter,
  database: string,
  tables: string[],
): Promise<unknown> {
  try {
    const chunks: string[][] = [];
    for (let i = 0; i < tables.length; i += 250) {
      chunks.push(tables.slice(i, i + 250));
    }
    const checkResults = await Promise.all(
      chunks.map((chunk) => {
        const placeholders = chunk.map(() => "?").join(", ");
        return adapter.executeReadQuery(
          `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders})`,
          [database, ...chunk],
        );
      }),
    );
    const existingTables = new Set<string>();
    for (const tableCheck of checkResults) {
      for (const r of tableCheck.rows ?? []) {
        existingTables.add(String(Object.values(r)[0]).toLowerCase());
      }
    }
    const missingTable = tables.find(
      (t) => !existingTables.has(t.toLowerCase()),
    );
    if (missingTable !== undefined) {
      return withTokenEstimate({
        success: false,
        error: escapeSinglePercent(
          sanitizeLogText(`Table '${missingTable}' does not exist in database '${database}'.`),
        ),
        code: "TABLE_NOT_FOUND",
        category: "resource",
        suggestion: "Table does not exist.",
        recoverable: false,
      });
    }
    return null;
  } catch (tableErr) {
    return formatHandlerErrorResponse(tableErr);
  }
}

async function handleCreateDump(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { database, tables, noData, singleTransaction } =
      CreateDumpSchema.parse(params);

    const hasTables = tables !== undefined && tables.length > 0;
    const [dbError, tableError] = await Promise.all([
      verifyDatabaseExists(adapter, database),
      hasTables ? verifyTablesExist(adapter, database, tables) : Promise.resolve(null),
    ]);
    if (dbError !== null) return dbError;
    if (tableError !== null) return tableError;

    let command = `mysqldump -u [username] -p ${quotePosixDouble(database)}`;

    if (tables && tables.length > 0) {
      const quotedTables = tables.map((t) => quotePosixDouble(t));
      command += ` ${quotedTables.join(" ")}`;
    }

    if (noData) {
      command += " --no-data";
    }

    if (singleTransaction) {
      command += " --single-transaction";
    }

    command += " > backup.sql";

    return withTokenEstimate({
      success: true,
      data: {
        command,
        note: "Replace [username] with your MySQL username. Add -h [host] if connecting to a remote server.",
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

async function handleRestoreDump(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { database, filename } = RestoreDumpSchema.parse(params);

    const dbError = await verifyDatabaseExists(adapter, database);
    if (dbError !== null) return dbError;

    if (/[&|;$`"\n\r<>\\]/.test(filename)) {
      return withTokenEstimate({
        success: false,
        error: "Filename contains invalid shell characters.",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    const command = `mysql -u [username] -p ${quotePosixDouble(database)} < "${filename}"`;

    return withTokenEstimate({
      success: true,
      data: {
        command,
        note: "Replace [username] with your MySQL username. Add -h [host] if connecting to a remote server.",
      },
    });
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

export function createCreateDumpTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_create_dump",
    title: "MySQL Create Dump",
    description: "Generate mysqldump command for backing up database.",
    group: "backup",
    inputSchema: CreateDumpSchemaBase,
    outputSchema: CreateDumpOutputSchema,
    requiredScopes: ["admin"],
    annotations: READ_ONLY,
    handler: (params: unknown, _context: RequestContext) =>
      handleCreateDump(adapter, params),
  };
}

export function createRestoreDumpTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_restore_dump",
    title: "MySQL Restore Dump",
    description: "Generate command for restoring from mysqldump backup.",
    group: "backup",
    inputSchema: RestoreDumpSchemaBase,
    outputSchema: RestoreDumpOutputSchema,
    requiredScopes: ["admin"],
    annotations: IDEMPOTENT,
    handler: (params: unknown, _context: RequestContext) =>
      handleRestoreDump(adapter, params),
  };
}
