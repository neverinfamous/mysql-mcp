/**
 * MySQL Admin Tools - Dump and Restore
 *
 * Tools for generating mysqldump and mysql restore commands.
 */

import { toRecord } from "../../../../utils/type-guards.js";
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

function coerceToString(value: unknown): string {
  return typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
    ? String(value)
    : JSON.stringify(value);
}

function coerceToBoolean(value: unknown): unknown {
  if (typeof value === "string") {
    return value.toLowerCase() === "true" || value === "1";
  }
  if (typeof value === "number") {
    return value === 1;
  }
  return value;
}

function preprocessCreateDumpInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const res = toRecord(input);
  if (res["database"] === undefined) {
    res["database"] =
      res["db"] ?? res["dbName"] ?? res["schema"] ?? res["schemaName"];
  }
  if (res["database"] !== undefined && typeof res["database"] !== "string") {
    res["database"] = coerceToString(res["database"]);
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
    res["noData"] = res["no_data"] ?? res["schemaOnly"] ?? res["schema_only"];
  }
  if (res["singleTransaction"] === undefined) {
    res["singleTransaction"] = res["single_transaction"];
  }
  res["noData"] = coerceToBoolean(res["noData"]);
  res["singleTransaction"] = coerceToBoolean(res["singleTransaction"]);
  return res;
}

function preprocessRestoreDumpInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const res = toRecord(input);
  if (res["database"] === undefined) {
    res["database"] =
      res["db"] ?? res["dbName"] ?? res["schema"] ?? res["schemaName"];
  }
  if (res["database"] !== undefined && typeof res["database"] !== "string") {
    res["database"] = coerceToString(res["database"]);
  }
  if (res["filename"] === undefined) {
    res["filename"] =
      res["file"] ??
      res["path"] ??
      res["filepath"] ??
      res["dumpFile"] ??
      res["dump_file"];
  }
  if (res["filename"] !== undefined && typeof res["filename"] !== "string") {
    res["filename"] = coerceToString(res["filename"]);
  }
  return res;
}

const CreateDumpSchemaBase = z.object({
  database: z.string().optional().describe("Database name"),
  db: z.string().optional().describe("Alias for database"),
  dbName: z.string().optional().describe("Alias for database"),
  schema: z.string().optional().describe("Alias for database"),
  schemaName: z.string().optional().describe("Alias for database"),
  tables: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Specific tables to dump"),
  table: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Alias for tables"),
  tableName: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Alias for tables"),
  name: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Alias for tables"),
  noData: z
    .union([z.boolean(), z.string(), z.number()])
    .optional()
    .default(false)
    .describe("Schema only, no data"),
  no_data: z.unknown().optional().describe("Alias for noData"),
  schemaOnly: z.unknown().optional().describe("Alias for noData"),
  schema_only: z.unknown().optional().describe("Alias for noData"),
  singleTransaction: z
    .union([z.boolean(), z.string(), z.number()])
    .optional()
    .default(false)
    .describe("Use single transaction for dump (no locking)"),
  single_transaction: z
    .unknown()
    .optional()
    .describe("Alias for singleTransaction"),
});

const CreateDumpSchema = z
  .preprocess(
    preprocessCreateDumpInput,
    z.object({
      database: z.string().optional(),
      db: z.string().optional(),
      dbName: z.string().optional(),
      schema: z.string().optional(),
      schemaName: z.string().optional(),
      tables: z
        .array(z.string())
        .min(1, "Tables array cannot be empty if provided")
        .optional(),
      table: z.unknown().optional(),
      tableName: z.unknown().optional(),
      name: z.unknown().optional(),
      noData: z.boolean().optional().default(false),
      singleTransaction: z.boolean().optional().default(false),
    }),
  )
  .transform((data) => ({
    database: data.database ?? "",
    tables: data.tables,
    noData: data.noData,
    singleTransaction: data.singleTransaction,
  }))
  .refine((data) => data.database !== "", {
    message: "database (or db/schema alias) is required",
  });

const RestoreDumpSchemaBase = z.object({
  database: z.string().optional().describe("Target database"),
  db: z.string().optional().describe("Alias for database"),
  dbName: z.string().optional().describe("Alias for database"),
  schema: z.string().optional().describe("Alias for database"),
  schemaName: z.string().optional().describe("Alias for database"),
  filename: z.string().optional().describe("Dump file to restore"),
  file: z.string().optional().describe("Alias for filename"),
  path: z.string().optional().describe("Alias for filename"),
  filepath: z.string().optional().describe("Alias for filename"),
  dumpFile: z.string().optional().describe("Alias for filename"),
  dump_file: z.string().optional().describe("Alias for filename"),
});

const RestoreDumpSchema = z
  .preprocess(
    preprocessRestoreDumpInput,
    z.object({
      database: z.string().optional(),
      db: z.string().optional(),
      dbName: z.string().optional(),
      schema: z.string().optional(),
      schemaName: z.string().optional(),
      filename: z.string().optional(),
      file: z.string().optional(),
      path: z.string().optional(),
      filepath: z.string().optional(),
      dumpFile: z.string().optional(),
      dump_file: z.string().optional(),
    }),
  )
  .transform((data) => ({
    database: data.database ?? "",
    filename: data.filename ?? "",
  }))
  .refine((data) => data.database !== "", {
    message: "database (or db/schema alias) is required",
  })
  .refine((data) => data.filename !== "", {
    message: "filename (or file/path alias) is required",
  });

async function verifyDatabaseExists(
  adapter: MySQLAdapter,
  database: string,
): Promise<Record<string, unknown> | null> {
  try {
    const dbCheck = await adapter.executeReadQuery(
      `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [database],
    );
    if (!dbCheck.rows || dbCheck.rows.length === 0) {
      return withTokenEstimate({
        success: false,
        error: `Database '${database}' does not exist.`,
        code: "DATABASE_NOT_FOUND",
        category: "resource",
        suggestion: "Database does not exist.",
        recoverable: false,
      });
    }
    return null;
  } catch (dbErr) {
    return withTokenEstimate({ ...formatHandlerErrorResponse(dbErr) });
  }
}

async function verifyTablesExist(
  adapter: MySQLAdapter,
  database: string,
  tables: string[],
): Promise<Record<string, unknown> | null> {
  try {
    const placeholders = tables.map(() => "?").join(", ");
    const tableCheck = await adapter.executeReadQuery(
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${placeholders})`,
      [database, ...tables],
    );

    const existingTables = new Set(
      (tableCheck.rows ?? []).map((r) =>
        String(Object.values(r)[0]).toLowerCase(),
      ),
    );
    const missingTable = tables.find(
      (t) => !existingTables.has(t.toLowerCase()),
    );
    if (missingTable !== undefined) {
      return withTokenEstimate({
        success: false,
        error: `Table '${missingTable}' does not exist in database '${database}'.`,
        code: "TABLE_NOT_FOUND",
        category: "resource",
        suggestion: "Table does not exist.",
        recoverable: false,
      });
    }
    return null;
  } catch (tableErr) {
    return withTokenEstimate({ ...formatHandlerErrorResponse(tableErr) });
  }
}

async function handleCreateDump(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { database, tables, noData, singleTransaction } =
      CreateDumpSchema.parse(params);

    const dbError = await verifyDatabaseExists(adapter, database);
    if (dbError !== null) return dbError;

    if (tables && tables.length > 0) {
      const tableError = await verifyTablesExist(adapter, database, tables);
      if (tableError !== null) return tableError;
    }

    let command = `mysqldump -u [username] -p "${database.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

    if (tables && tables.length > 0) {
      const quotedTables = tables.map(
        (t) => `"${t.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`,
      );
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
    return withTokenEstimate({ ...formatHandlerErrorResponse(err) });
  }
}

async function handleRestoreDump(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { database, filename } = RestoreDumpSchema.parse(params);

    const dbError = await verifyDatabaseExists(adapter, database);
    if (dbError !== null) return dbError;

    if (/[&|;$`"\n\r<>]/.test(filename)) {
      return withTokenEstimate({
        success: false,
        error: "Filename contains invalid shell characters.",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    const command = `mysql -u [username] -p "${database.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}" < "${filename}"`;

    return withTokenEstimate({
      success: true,
      data: {
        command,
        note: "Replace [username] with your MySQL username. Add -h [host] if connecting to a remote server.",
      },
    });
  } catch (err) {
    return withTokenEstimate({ ...formatHandlerErrorResponse(err) });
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
