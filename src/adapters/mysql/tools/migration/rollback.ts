/**
 * MySQL Migration Tools — Rollback
 *
 * Extracted from migration-query.ts for modularity.
 */

import { getString, getNumber, getOptionalString } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  MigrationRollbackSchemaBase,
  MigrationRollbackSchema,
  MigrationRollbackOutputSchema,
} from "../../schemas/index.js";
import {
  formatRecord,
  makeMigrationResponse,
  resolveMigrationTarget,
  trackingTableExists,
} from "./helpers.js";
import { DESTRUCTIVE } from "../../../../utils/annotations.js";

interface RollbackParsedInput {
  id?: number | undefined;
  version?: string | undefined;
  dryRun?: boolean | undefined;
  database?: string | undefined;
}

function validateRollbackSelector(
  parsed: RollbackParsedInput,
): ReturnType<typeof withTokenEstimate> | null {
  if (parsed.id === undefined && parsed.version === undefined) {
    return withTokenEstimate(
      makeMigrationResponse({
        success: false as const,
        error: "Either 'id' or 'version' is required to identify the migration to roll back.",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: true,
      }),
    );
  }
  if (parsed.id !== undefined && Number.isNaN(parsed.id)) {
    return withTokenEstimate(
      makeMigrationResponse({
        success: false as const,
        error: `Invalid migration id: expected a number, got "${String(parsed.id)}"`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: true,
      }),
    );
  }
  return null;
}

async function resolveRollbackRow(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  parsed: RollbackParsedInput,
): Promise<
  | { row: Record<string, unknown>; rowId: number; rowVersion: string; rollbackSql: string }
  | { errorResult: ReturnType<typeof withTokenEstimate> }
> {
  const validationErr = validateRollbackSelector(parsed);
  if (validationErr !== null) return { errorResult: validationErr };

  const coercedId = parsed.id;
  const whereClause = coercedId !== undefined ? "id = ?" : "version = ?";
  const findResult = await adapter.executeReadQuery(
    `SELECT * FROM ${qualifiedTable} WHERE ${whereClause} ORDER BY id DESC LIMIT 1`,
    [coercedId ?? parsed.version],
  );
  const findRows = findResult.rows ?? [];
  if (findRows.length === 0) {
    const idLabel = coercedId !== undefined ? `id ${String(coercedId)}` : `version "${parsed.version ?? ""}"`;
    return {
      errorResult: withTokenEstimate(
        makeMigrationResponse({
          success: false as const,
          error: `Migration not found: ${idLabel}`,
          code: "NOT_FOUND",
          category: "validation",
          recoverable: true,
        }),
      ),
    };
  }

  const row = findRows[0] ?? {};
  const rowId = getNumber(row, "id");
  const rowVersion = getString(row, "version");
  if (row["status"] === "rolled_back") {
    return {
      errorResult: withTokenEstimate(
        makeMigrationResponse({
          success: false as const,
          error: `Migration "${rowVersion}" (id: ${String(rowId)}) has already been rolled back.`,
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: true,
        }),
      ),
    };
  }

  const rollbackSql = getOptionalString(row, "rollback_sql") ?? null;
  if (rollbackSql === null) {
    return {
      errorResult: withTokenEstimate(
        makeMigrationResponse({
          success: false as const,
          error: `Migration "${rowVersion}" (id: ${String(rowId)}) has no rollback SQL stored. Manual rollback required.`,
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: true,
        }),
      ),
    };
  }
  return { row, rowId, rowVersion, rollbackSql };
}

async function executeRollbackStatements(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  lookup: { row: Record<string, unknown>; rowId: number; rowVersion: string; rollbackSql: string },
): Promise<ReturnType<typeof withTokenEstimate>> {
  const { row, rowId, rowVersion, rollbackSql } = lookup;
  try {
    await adapter.executeWriteQuery(rollbackSql);
    await adapter.executeWriteQuery(
      `UPDATE ${qualifiedTable} SET status = 'rolled_back' WHERE id = ?`,
      [rowId],
    );
    return withTokenEstimate(
      makeMigrationResponse({
        success: true as const,
        data: { dryRun: false, rollbackSql, record: { ...formatRecord(row), status: "rolled_back" } },
      }),
    );
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return withTokenEstimate(
      makeMigrationResponse({
        success: false as const,
        error: `Rollback failed for migration "${rowVersion}" (id: ${String(rowId)}): ${msg}.`,
        code: "QUERY_ERROR",
        category: "query",
        recoverable: false,
      }),
    );
  }
}

/**
 * Roll back a previously recorded or applied migration by ID or version.
 */
export function createMigrationRollbackTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_rollback",
    title: "Migration Rollback",
    description:
      "Roll back a specific migration by ID or version. " +
      "Executes the stored rollback_sql and updates status to 'rolled_back'. " +
      "Use dryRun: true to preview the rollback SQL without executing.",
    group: "migration",
    requiredScopes: ["admin"],
    inputSchema: MigrationRollbackSchemaBase,
    outputSchema: MigrationRollbackOutputSchema,
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationRollbackSchema.parse(params);
        const resolved = await resolveMigrationTarget(adapter, parsed.database, true);
        if ("errorResponse" in resolved) return withTokenEstimate(resolved.errorResponse);
        const { targetSchema, qualifiedTable } = resolved;
        if (!(await trackingTableExists(adapter, targetSchema))) {
          return withTokenEstimate(
            makeMigrationResponse({
              success: false as const,
              error: `Migration tracking table not found in database '${targetSchema}'. No migrations to roll back.`,
              code: "NOT_FOUND",
              category: "resource",
              recoverable: true,
            }),
          );
        }

        const lookup = await resolveRollbackRow(adapter, qualifiedTable, parsed);
        if ("errorResult" in lookup) return lookup.errorResult;
        if (parsed.dryRun === true) {
          return withTokenEstimate(
            makeMigrationResponse({
              success: true as const,
              data: { dryRun: true, rollbackSql: lookup.rollbackSql, record: formatRecord(lookup.row) },
            }),
          );
        }
        return await executeRollbackStatements(adapter, qualifiedTable, lookup);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
