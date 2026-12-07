/**
 * MySQL Migration Tools — Shared Helpers
 *
 * Constants, SQL builders, and utilities used by migration tool factories.
 */

import { getString, getNumber, getOptionalString } from "../../../../utils/type-guards.js";
import { escapeSinglePercent, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { estimateObjectBytes } from "../../../../utils/tokens.js";
import { createHash } from "node:crypto";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  escapeIdentifier,
  validateIdentifier,
} from "../../../../utils/validators.js";

// =============================================================================
// Migration tracking — shared helpers
// =============================================================================

export const TRACKING_TABLE = "_mcp_schema_versions";

export interface MigrationErrorPayload {
  [key: string]: unknown;
  success: false;
  error: string;
  code: string;
  category: string;
  suggestion?: string;
  recoverable: boolean;
  metrics: { tokenEstimate: number };
}

/**
 * Attach UTF-8 byte-based token estimate to any migration response object.
 */
export function makeMigrationResponse<T extends Record<string, unknown>>(
  payload: T,
): T & { metrics: { tokenEstimate: number } } {
  const normalized = { ...payload };
  if (normalized["success"] === false) {
    if (typeof normalized["error"] === "string") {
      Object.assign(normalized, {
        error: escapeSinglePercent(sanitizeLogText(normalized["error"])),
      });
    }
    if (typeof normalized["suggestion"] === "string") {
      Object.assign(normalized, {
        suggestion: sanitizeLogText(normalized["suggestion"]),
      });
    }
  }
  const tokenEstimate = Math.ceil(estimateObjectBytes(normalized) / 4);
  return { ...normalized, metrics: { tokenEstimate } };
}

/**
 * Resolve target schema name, qualified table name, and optional schema existence check.
 */
export async function resolveMigrationTarget(
  adapter: MySQLAdapter,
  database: string | undefined,
  verifySchemaExists = false,
): Promise<
  | { targetSchema: string; qualifiedTable: string; trackingExists?: boolean }
  | { errorResponse: MigrationErrorPayload }
> {
  if (typeof database === "string") {
    validateIdentifier(database, "schema");
  }
  let targetSchema = database;
  if (!targetSchema) {
    const dbRow = (await adapter.executeReadQuery("SELECT DATABASE() as db"))
      .rows?.[0];
    targetSchema = (dbRow ? getString(dbRow, "db") : "") || "mysql";
  }
  if (verifySchemaExists && typeof database === "string") {
    const schemaCheck = await adapter.executeReadQuery(
      "SELECT EXISTS(SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?) AS schema_exists",
      [database],
    );
    const schemaRow = (schemaCheck.rows ?? [])[0];
    const schemaExists =
      schemaRow?.["schema_exists"] === 1 || schemaRow?.["schema_exists"] === true;
    if (!schemaExists) {
      return {
        errorResponse: makeMigrationResponse({
          success: false as const,
          error: `Database '${database}' does not exist.`,
          code: "DATABASE_NOT_FOUND",
          category: "resource",
          suggestion:
            "Database not found. Use mysql_list_schemas to see available databases.",
          recoverable: true,
        }),
      };
    }
  }
  const qualifiedTable = `\`${escapeIdentifier(targetSchema)}\`.\`${escapeIdentifier(TRACKING_TABLE)}\``;
  return { targetSchema, qualifiedTable };
}

/**
 * Resolve target schema + tracking table name and check whether `_mcp_schema_versions` exists in one RTT when database is provided.
 */
export async function resolveMigrationTargetAndExists(
  adapter: MySQLAdapter,
  database?: string,
): Promise<
  | { targetSchema: string; qualifiedTable: string; tableExists: boolean }
  | { errorResponse: unknown }
> {
  if (typeof database === "string") {
    validateIdentifier(database, "schema");
    const [schemaCheck, tableExists] = await Promise.all([
      adapter.executeReadQuery(
        "SELECT EXISTS(SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?) AS schema_exists",
        [database],
      ),
      trackingTableExists(adapter, database),
    ]);
    const schemaRow = (schemaCheck.rows ?? [])[0];
    const schemaExists =
      schemaRow?.["schema_exists"] === 1 || schemaRow?.["schema_exists"] === true;
    if (!schemaExists) {
      return {
        errorResponse: makeMigrationResponse({
          success: false as const,
          error: `Database '${database}' does not exist.`,
          code: "DATABASE_NOT_FOUND",
          category: "resource",
          suggestion:
            "Database not found. Use mysql_list_schemas to see available databases.",
          recoverable: true,
        }),
      };
    }
    const qualifiedTable = `\`${escapeIdentifier(database)}\`.\`${escapeIdentifier(TRACKING_TABLE)}\``;
    return { targetSchema: database, qualifiedTable, tableExists };
  }

  const combined = await adapter.executeReadQuery(
    `SELECT DATABASE() AS db, EXISTS (
      SELECT 1 FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?
    ) AS table_exists`,
    [TRACKING_TABLE],
  );
  const firstRow = (combined.rows ?? [])[0];
  const targetSchema = (firstRow ? getString(firstRow, "db") : "") || "mysql";
  const qualifiedTable = `\`${escapeIdentifier(targetSchema)}\`.\`${escapeIdentifier(TRACKING_TABLE)}\``;
  const tableExists =
    firstRow?.["table_exists"] === 1 || firstRow?.["table_exists"] === true;
  return { targetSchema, qualifiedTable, tableExists };
}

/**
 * Check whether the _mcp_schema_versions tracking table exists in targetSchema.
 */
export async function trackingTableExists(
  adapter: MySQLAdapter,
  targetSchema: string,
): Promise<boolean> {
  const check = await adapter.executeReadQuery(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    ) AS table_exists`,
    [targetSchema, TRACKING_TABLE],
  );
  const firstRow = (check.rows ?? [])[0];
  return (
    firstRow?.["table_exists"] === 1 || firstRow?.["table_exists"] === true
  );
}

/**
 * Build the CREATE TABLE DDL for the tracking table.
 * Accepts a pre-computed qualified table name.
 */
export function buildCreateTrackingTableSql(qualifiedTable: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${qualifiedTable} (
  id INT AUTO_INCREMENT PRIMARY KEY,
  version VARCHAR(50) NOT NULL,
  description TEXT,
  applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  applied_by VARCHAR(255),
  migration_hash VARCHAR(64) NOT NULL,
  migration_sql TEXT NOT NULL,
  source_system VARCHAR(50),
  rollback_sql TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'applied',
  error_information TEXT,
  CHECK (status IN ('applied', 'recorded', 'rolled_back', 'failed'))
)`;
}

/**
 * Ensure the _mcp_schema_versions table exists in the target schema (defaults to active database).
 * Returns true if the table was newly created, false if it already existed.
 */
export async function ensureTrackingTable(
  adapter: MySQLAdapter,
  database?: string,
  resolved?: { targetSchema: string; qualifiedTable: string },
): Promise<boolean> {
  let targetSchema: string;
  let qualifiedTable: string;
  if (resolved) {
    targetSchema = resolved.targetSchema;
    qualifiedTable = resolved.qualifiedTable;
  } else {
    const resolvedTarget = await resolveMigrationTarget(adapter, database);
    if ("errorResponse" in resolvedTarget) {
      return false;
    }
    targetSchema = resolvedTarget.targetSchema;
    qualifiedTable = resolvedTarget.qualifiedTable;
  }

  const check = await adapter.executeReadQuery(
    `SELECT EXISTS (
      SELECT 1 FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
    ) AS table_exists`,
    [targetSchema, TRACKING_TABLE],
  );

  const firstRow = (check.rows ?? [])[0];
  const existed =
    firstRow?.["table_exists"] === 1 || firstRow?.["table_exists"] === true;

  if (!existed) {
    await adapter.executeWriteQuery(
      buildCreateTrackingTableSql(qualifiedTable),
    );
  }
  return !existed;
}

export function hashMigrationSql(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

interface DuplicateHashError {
  success: false;
  error: string;
  code: string;
  category: string;
  recoverable: boolean;
  metrics?: { tokenEstimate: number };
}

function buildDuplicateHashError(
  error: string,
  code: string,
  recoverable: boolean,
): DuplicateHashError {
  return makeMigrationResponse({
    success: false as const,
    error,
    code,
    category: "validation",
    recoverable,
  });
}

function resolveDuplicateHashConflict(
  rows: Record<string, unknown>[],
  version: string,
  migrationHash: string,
): DuplicateHashError | null {
  if (rows.length === 0) return null;
  const versionMatch = rows.find((r) => r["version"] === version);
  if (versionMatch) {
    if (
      versionMatch["migration_hash"] !== undefined &&
      versionMatch["migration_hash"] !== migrationHash
    ) {
      return buildDuplicateHashError(
        `Checksum mismatch for migration "${version}". The version already exists but with a different SQL hash.`,
        "CHECKSUM_MISMATCH",
        false,
      );
    }
    const status = getString(versionMatch, "status");
    return buildDuplicateHashError(
      `Migration "${version}" has already been ${status}.`,
      status === "applied" ? "ALREADY_APPLIED" : "ALREADY_RECORDED",
      true,
    );
  }
  const dup = rows[0] ?? {};
  const dupId = getNumber(dup, "id");
  const dupVersion = getString(dup, "version");
  return buildDuplicateHashError(
    `Duplicate migration detected: version "${dupVersion}" (id: ${String(dupId)}) has the same SQL hash. ` +
      `Use a different migration SQL or roll back the existing one first.`,
    "DUPLICATE_MIGRATION",
    true,
  );
}

/**
 * Check for an already-applied migration with the same version or SQL hash in one query.
 * Returns an error result object if duplicate/conflict found, or null if clear.
 */
export async function checkDuplicateHash(
  adapter: MySQLAdapter,
  version: string,
  migrationSql: string,
  database?: string,
  resolved?: { targetSchema: string; qualifiedTable: string },
): Promise<{
  migrationHash: string;
  duplicateError: null | DuplicateHashError;
}> {
  let qualifiedTable: string;
  if (resolved) {
    qualifiedTable = resolved.qualifiedTable;
  } else {
    const resolvedTarget = await resolveMigrationTarget(adapter, database);
    if ("errorResponse" in resolvedTarget) {
      return {
        migrationHash: hashMigrationSql(migrationSql),
        duplicateError: resolvedTarget.errorResponse,
      };
    }
    qualifiedTable = resolvedTarget.qualifiedTable;
  }
  const migrationHash = hashMigrationSql(migrationSql);
  const conflictCheck = await adapter.executeReadQuery(
    `SELECT id, version, status, migration_hash FROM ${qualifiedTable}
     WHERE (version = ? OR migration_hash = ?) AND status IN ('applied', 'recorded')`,
    [version, migrationHash],
  );
  return {
    migrationHash,
    duplicateError: resolveDuplicateHashConflict(
      conflictCheck.rows ?? [],
      version,
      migrationHash,
    ),
  };
}

export interface FormattedRecord {
  id: number;
  version: string;
  description: string | null;
  appliedAt: string;
  appliedBy: string | null;
  migrationHash: string;
  sourceSystem: string | null;
  status: string;
  errorInformation?: string | null;
  outOfOrder?: boolean;
}

export function formatRecord(row: Record<string, unknown>): FormattedRecord {
  const appliedAt = row["applied_at"];
  const appliedAtStr =
    appliedAt instanceof Date
      ? appliedAt.toISOString()
      : ((typeof appliedAt === "string" ? appliedAt : null) ?? "");
  const rawDescription = getOptionalString(row, "description");
  const rawErrorInfo = getOptionalString(row, "error_information");
  const rawAppliedBy = getOptionalString(row, "applied_by");
  const rawSourceSystem = getOptionalString(row, "source_system");
  return {
    id: getNumber(row, "id"),
    version: sanitizeLogText(getString(row, "version")),
    description: rawDescription !== undefined ? sanitizeLogText(rawDescription) : null,
    appliedAt: appliedAtStr,
    appliedBy: rawAppliedBy !== undefined ? sanitizeLogText(rawAppliedBy) : null,
    migrationHash: sanitizeLogText(getString(row, "migration_hash")),
    sourceSystem: rawSourceSystem !== undefined ? sanitizeLogText(rawSourceSystem) : null,
    status: sanitizeLogText(getString(row, "status")),
    ...(row["error_information"] !== undefined
      ? {
          errorInformation: rawErrorInfo !== undefined ? sanitizeLogText(rawErrorInfo) : null,
        }
      : {}),
    ...(row["out_of_order"] !== undefined
      ? {
          outOfOrder: Boolean(row["out_of_order"]),
        }
      : {}),
  };
}
