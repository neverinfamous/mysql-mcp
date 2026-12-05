/**
 * MySQL Migration Tools — Schema Version Tracking
 *
 * Migration init, record, and apply tools.
 * 3 tools total.
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  MigrationInitSchemaBase,
  MigrationInitSchema,
  MigrationRecordSchemaBase,
  MigrationRecordSchema,
  MigrationApplySchemaBase,
  MigrationApplySchema,
  // Output schemas
  MigrationInitOutputSchema,
  MigrationRecordOutputSchema,
  MigrationApplyOutputSchema,
} from "../../schemas/index.js";
import {
  buildCreateTrackingTableSql,
  checkDuplicateHash,
  hashMigrationSql,
  formatRecord,
  makeMigrationResponse,
  resolveMigrationTargetAndExists,
} from "./helpers.js";
import { WRITE, DESTRUCTIVE } from "../../../../utils/annotations.js";
import { logger } from "../../../../utils/logger.js";

const INSERTED_MIGRATION_COLS =
  "id, version, description, applied_at, applied_by, migration_hash, source_system, rollback_sql IS NOT NULL AS has_rollback, status, error_information";

async function fetchInsertedMigrationRow(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  lastInsertId: number | bigint | undefined,
  version: string,
  migrationHash: string,
): Promise<Record<string, unknown>[]> {
  const hasValidId =
    (typeof lastInsertId === "number" && Number.isFinite(lastInsertId) && lastInsertId > 0) ||
    (typeof lastInsertId === "bigint" && lastInsertId > 0n);
  const result = hasValidId
    ? await adapter.executeReadQuery(
        `SELECT ${INSERTED_MIGRATION_COLS} FROM ${qualifiedTable} WHERE id = ?`,
        [Number(lastInsertId)],
      )
    : await adapter.executeReadQuery(
        `SELECT ${INSERTED_MIGRATION_COLS} FROM ${qualifiedTable} WHERE version = ? AND migration_hash = ? ORDER BY id DESC LIMIT 1`,
        [version, migrationHash],
      );
  return result.rows ?? [];
}

async function recordFailedApply(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  parsed: {
    version: string;
    description?: string | undefined;
    appliedBy?: string | undefined;
    migrationSql: string;
    sourceSystem?: string | undefined;
    rollbackSql?: string | undefined;
  },
  migrationHash: string,
  message: string,
): Promise<void> {
  try {
    await adapter.executeWriteQuery(
      `INSERT INTO ${qualifiedTable}
       (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql, status, error_information)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'failed', ?)`,
      [
        parsed.version,
        parsed.description ?? null,
        parsed.appliedBy ?? null,
        migrationHash,
        parsed.migrationSql,
        parsed.sourceSystem ?? null,
        parsed.rollbackSql ?? null,
        message,
      ],
    );
  } catch (err) {
    // Best-effort: if we can't record the failure, still return the error
    logger.warn("Best-effort recording of failed migration threw an error", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// =============================================================================
// mysql_migration_init
// =============================================================================

export function createMigrationInitTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_migration_init",
    title: "Migration Init",
    description:
      "Initialize or verify the schema version tracking table (_mcp_schema_versions). " +
      "Idempotent — safe to call repeatedly. Returns current tracking state.",
    group: "migration",
    requiredScopes: ["write"],
    inputSchema: MigrationInitSchemaBase,
    outputSchema: MigrationInitOutputSchema,
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationInitSchema.parse(params);
        const resolved = await resolveMigrationTargetAndExists(adapter, parsed.database);
        if ("errorResponse" in resolved) {
          return resolved.errorResponse;
        }
        const { qualifiedTable, tableExists: existed } = resolved;

        let existingRecords = 0;
        if (!existed) {
          await adapter.executeWriteQuery(
            buildCreateTrackingTableSql(qualifiedTable),
          );
        } else {
          const countResult = await adapter.executeReadQuery(
            `SELECT COUNT(*) AS count FROM ${qualifiedTable}`,
          );
          const countRow = (countResult.rows ?? [])[0];
          existingRecords = toFiniteNumber(countRow?.["count"]) ?? 0;
        }

        return makeMigrationResponse({
          success: true as const,
          data: {
            tableCreated: !existed,
            tableName: qualifiedTable,
            existingRecords,
          },
        });
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

async function ensureTrackingTableIfMissing(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  tableExists: boolean,
): Promise<boolean> {
  if (tableExists) return false;
  await adapter.executeWriteQuery(buildCreateTrackingTableSql(qualifiedTable));
  return true;
}

async function resolveMigrationHashForWrite(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  tableExists: boolean,
  version: string,
  migrationSql: string,
  database: string | undefined,
  resolved: { targetSchema: string; qualifiedTable: string },
): Promise<
  | { ok: true; migrationHash: string }
  | { ok: false; errorResponse: unknown }
> {
  const created = await ensureTrackingTableIfMissing(adapter, qualifiedTable, tableExists);
  if (created) {
    return { ok: true, migrationHash: hashMigrationSql(migrationSql) };
  }
  const dupCheck = await checkDuplicateHash(adapter, version, migrationSql, database, resolved);
  if (dupCheck.duplicateError) {
    return { ok: false, errorResponse: dupCheck.duplicateError };
  }
  return { ok: true, migrationHash: dupCheck.migrationHash };
}

// =============================================================================
// mysql_migration_record
// =============================================================================

async function executeMigrationRecord(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = MigrationRecordSchema.parse(params);
    const resolved = await resolveMigrationTargetAndExists(adapter, parsed.database);
    if ("errorResponse" in resolved) {
      return resolved.errorResponse;
    }
    const { qualifiedTable, tableExists } = resolved;

    const hashOutcome = await resolveMigrationHashForWrite(
      adapter,
      qualifiedTable,
      tableExists,
      parsed.version,
      parsed.migrationSql,
      parsed.database,
      resolved,
    );
    if (!hashOutcome.ok) return hashOutcome.errorResponse;
    const { migrationHash } = hashOutcome;

    const insertRes = await adapter.executeWriteQuery(
      `INSERT INTO ${qualifiedTable}
     (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'recorded')`,
      [
        parsed.version,
        parsed.description ?? null,
        parsed.appliedBy ?? null,
        migrationHash,
        parsed.migrationSql,
        parsed.sourceSystem ?? null,
        parsed.rollbackSql ?? null,
      ],
    );

    const resultRows = await fetchInsertedMigrationRow(
      adapter,
      qualifiedTable,
      insertRes.lastInsertId,
      parsed.version,
      migrationHash,
    );
    if (resultRows.length === 0) {
      return makeMigrationResponse({
        success: false as const,
        error: "Failed to insert migration record.",
        code: "INTERNAL_ERROR",
        category: "system",
        recoverable: false,
      });
    }
    const row = resultRows[0] ?? {};
    return makeMigrationResponse({
      success: true as const,
      data: { record: formatRecord(row) },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createMigrationRecordTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_record",
    title: "Migration Record",
    description:
      "Record a migration in the schema version tracking table with status 'recorded' (metadata only, SQL not executed). " +
      "Use mysql_migration_apply instead to execute SQL and record with status 'applied'. " +
      "Auto-provisions the tracking table on first use. " +
      "Computes SHA-256 hash for idempotency detection.",
    group: "migration",
    requiredScopes: ["write"],
    inputSchema: MigrationRecordSchemaBase,
    outputSchema: MigrationRecordOutputSchema,
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) =>
      executeMigrationRecord(adapter, params),
  };
}

// =============================================================================
// mysql_migration_apply
// =============================================================================

async function executeMigrationApply(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = MigrationApplySchema.parse(params);
    const resolved = await resolveMigrationTargetAndExists(adapter, parsed.database);
    if ("errorResponse" in resolved) {
      return resolved.errorResponse;
    }
    const { qualifiedTable, tableExists } = resolved;

    const hashOutcome = await resolveMigrationHashForWrite(
      adapter,
      qualifiedTable,
      tableExists,
      parsed.version,
      parsed.migrationSql,
      parsed.database,
      resolved,
    );
    if (!hashOutcome.ok) return hashOutcome.errorResponse;
    const { migrationHash } = hashOutcome;

    // Do not wrap DDL in a transaction since MySQL DDL commits implicitly.
    try {
      await adapter.executeWriteQuery(parsed.migrationSql);
      const insertRes = await adapter.executeWriteQuery(
        `INSERT INTO ${qualifiedTable}
         (version, description, applied_by, migration_hash, migration_sql, source_system, rollback_sql, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'applied')`,
        [
          parsed.version,
          parsed.description ?? null,
          parsed.appliedBy ?? null,
          migrationHash,
          parsed.migrationSql,
          parsed.sourceSystem ?? null,
          parsed.rollbackSql ?? null,
        ],
      );

      const resultRows = await fetchInsertedMigrationRow(
        adapter,
        qualifiedTable,
        insertRes.lastInsertId,
        parsed.version,
        migrationHash,
      );
      if (resultRows.length === 0) {
        return makeMigrationResponse({
          success: false as const,
          error: "Migration was applied but failed to insert tracking record.",
          code: "INTERNAL_ERROR",
          category: "system",
          recoverable: false,
        });
      }
      return makeMigrationResponse({
        success: true as const,
        data: { record: formatRecord(resultRows[0] ?? {}) },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      await recordFailedApply(adapter, qualifiedTable, parsed, migrationHash, message);
      return makeMigrationResponse({
        success: false as const,
        error: `Migration "${parsed.version}" failed: ${message}. Warning: If this was a DDL statement, partial changes may exist.`,
        code: "QUERY_ERROR",
        category: "query",
        recoverable: false,
      });
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createMigrationApplyTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_apply",
    title: "Migration Apply",
    description:
      "Execute migration SQL and record it atomically. Note: MySQL DDL statements cannot be rolled back, they commit the current transaction. " +
      "Auto-provisions the tracking table on first use. " +
      "Use mysql_migration_record instead if you only need to log an already-applied migration.",
    group: "migration",
    requiredScopes: ["admin"],
    inputSchema: MigrationApplySchemaBase,
    outputSchema: MigrationApplyOutputSchema,
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) =>
      executeMigrationApply(adapter, params),
  };
}
