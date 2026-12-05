/**
 * MySQL Migration Tools — History & Status Queries
 *
 * Extracted from migration-query.ts for modularity.
 */

import { getString, toFiniteNumber } from "../../../../utils/type-guards.js";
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
  MigrationHistorySchemaBase,
  MigrationHistorySchema,
  MigrationStatusSchemaBase,
  MigrationStatusSchema,
  MigrationHistoryOutputSchema,
  MigrationStatusOutputSchema,
} from "../../schemas/index.js";
import {
  formatRecord,
  makeMigrationResponse,
  resolveMigrationTarget,
  trackingTableExists,
} from "./helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";

function formatAppliedAt(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  return typeof val === "string" ? val : "";
}

async function fetchMigrationHistoryData(
  adapter: MySQLAdapter,
  qualifiedTable: string,
  status: string | undefined,
  sourceSystem: string | undefined,
  limit: number,
  offset: number,
): Promise<{
  records: ReturnType<typeof formatRecord>[];
  total: number;
  limit: number;
  offset: number;
}> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (status != null) {
    conditions.push("status = ?");
    values.push(status);
  }
  if (sourceSystem != null) {
    conditions.push("source_system = ?");
    values.push(sourceSystem);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const aliasedWhere = whereClause
    ? whereClause.replace(/status/g, "m.status").replace(/source_system/g, "m.source_system")
    : "";

  const countResult = await adapter.executeReadQuery(
    `SELECT COUNT(*) AS count FROM ${qualifiedTable} ${whereClause}`,
    values.length > 0 ? values : undefined,
  );
  const total = toFiniteNumber((countResult.rows ?? [])[0]?.["count"]) ?? 0;

  const dataResult = await adapter.executeReadQuery(
    `SELECT m.id, m.version, m.description, m.applied_at, m.applied_by,
          m.migration_hash, m.source_system, m.rollback_sql IS NOT NULL AS has_rollback, m.status, m.error_information,
          (SELECT EXISTS(SELECT 1 FROM ${qualifiedTable} prev WHERE prev.status IN ('applied', 'recorded') AND prev.id < m.id AND prev.version > m.version)) AS out_of_order
   FROM ${qualifiedTable} m
   ${aliasedWhere}
   ORDER BY m.applied_at DESC
   LIMIT ? OFFSET ?`,
    [...values, limit, offset],
  );

  return { records: (dataResult.rows ?? []).map(formatRecord), total, limit, offset };
}

async function fetchMigrationStatusData(
  adapter: MySQLAdapter,
  qualifiedTable: string,
): Promise<{
  initialized: boolean;
  latestVersion: string | null;
  latestAppliedAt: string | null;
  counts: {
    total: number;
    applied: number;
    recorded: number;
    rolledBack: number;
    failed: number;
  };
  sourceSystems: string[];
}> {
  const statsResult = await adapter.executeReadQuery(
    `SELECT
    COUNT(*) AS total,
    SUM(IF(status = 'applied', 1, 0)) AS applied,
    SUM(IF(status = 'recorded', 1, 0)) AS recorded,
    SUM(IF(status = 'rolled_back', 1, 0)) AS rolled_back,
    SUM(IF(status = 'failed', 1, 0)) AS failed
  FROM ${qualifiedTable}`,
  );
  const statsRow = (statsResult.rows ?? [])[0] ?? {};

  const latestResult = await adapter.executeReadQuery(
    `SELECT version, applied_at FROM ${qualifiedTable}
   WHERE status = 'applied'
   ORDER BY applied_at DESC, id DESC LIMIT 1`,
  );
  const latestRow = (latestResult.rows ?? [])[0];

  const systemsResult = await adapter.executeReadQuery(
    `SELECT DISTINCT source_system FROM ${qualifiedTable}
   WHERE source_system IS NOT NULL
   ORDER BY source_system`,
  );
  const sourceSystems = (systemsResult.rows ?? []).map((r) => getString(r, "source_system"));

  return {
    initialized: true,
    latestVersion: latestRow != null ? (getString(latestRow, "version")) : null,
    latestAppliedAt: latestRow != null ? formatAppliedAt(latestRow["applied_at"]) : null,
    counts: {
      total: toFiniteNumber(statsRow["total"]) ?? 0,
      applied: toFiniteNumber(statsRow["applied"]) ?? 0,
      recorded: toFiniteNumber(statsRow["recorded"]) ?? 0,
      rolledBack: toFiniteNumber(statsRow["rolled_back"]) ?? 0,
      failed: toFiniteNumber(statsRow["failed"]) ?? 0,
    },
    sourceSystems,
  };
}

/**
 * Query migration history with optional filtering by status and source system.
 */
export function createMigrationHistoryTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_history",
    title: "Migration History",
    description:
      "Query migration history with optional filtering by status and source system. " +
      "Returns paginated results ordered by applied_at descending.",
    group: "migration",
    requiredScopes: ["read"],
    inputSchema: MigrationHistorySchemaBase,
    outputSchema: MigrationHistoryOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationHistorySchema.parse(params);
        const resolved = await resolveMigrationTarget(adapter, parsed.database, true);
        if ("errorResponse" in resolved) {
          return withTokenEstimate(resolved.errorResponse);
        }
        const limit = parsed.limit ?? 50;
        const offset = parsed.offset ?? 0;

        if (!(await trackingTableExists(adapter, resolved.targetSchema))) {
          return withTokenEstimate(
            makeMigrationResponse({
              success: true as const,
              data: { records: [], total: 0, limit, offset },
            }),
          );
        }

        const data = await fetchMigrationHistoryData(
          adapter, resolved.qualifiedTable, parsed.status, parsed.sourceSystem, limit, offset,
        );
        return withTokenEstimate(makeMigrationResponse({ success: true as const, data }));
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}

/**
 * Retrieve aggregate migration tracking status for the target database.
 */
export function createMigrationStatusTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_migration_status",
    title: "Migration Status",
    description:
      "Get current migration tracking status: latest version, counts by status, " +
      "and list of source systems. Returns initialized: false if tracking table does not exist.",
    group: "migration",
    requiredScopes: ["read"],
    inputSchema: MigrationStatusSchemaBase,
    outputSchema: MigrationStatusOutputSchema,
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = MigrationStatusSchema.parse(params);
        const resolved = await resolveMigrationTarget(adapter, parsed.database, true);
        if ("errorResponse" in resolved) {
          return withTokenEstimate(resolved.errorResponse);
        }

        if (!(await trackingTableExists(adapter, resolved.targetSchema))) {
          return withTokenEstimate(
            makeMigrationResponse({
              success: true as const,
              data: {
                initialized: false,
                latestVersion: null,
                latestAppliedAt: null,
                counts: { total: 0, applied: 0, recorded: 0, rolledBack: 0, failed: 0 },
                sourceSystems: [],
              },
            }),
          );
        }

        const data = await fetchMigrationStatusData(adapter, resolved.qualifiedTable);
        return withTokenEstimate(makeMigrationResponse({ success: true as const, data }));
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
