/**
 * MySQL Admin Tools - Table Maintenance
 *
 * Tools for table maintenance operations.
 * 6 tools: optimize, analyze, check, repair, flush, kill.
 */

import { ZodError } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import {
  escapeSinglePercent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  OptimizeTableSchema,
  OptimizeTableSchemaBase,
  AnalyzeTableSchema,
  AnalyzeTableSchemaBase,
  CheckTableSchema,
  CheckTableSchemaBase,
  RepairTableSchema,
  RepairTableSchemaBase,
  FlushTablesSchema,
  FlushTablesSchemaBase,
  KillQuerySchema,
  KillQuerySchemaBase,
  OptimizeTableOutputSchema,
  AnalyzeTableOutputSchema,
  CheckTableOutputSchema,
  RepairTableOutputSchema,
  FlushTablesOutputSchema,
  KillQueryOutputSchema,
} from "../../schemas/index.js";

import { ErrorCategory } from "../../../../types/modules/error-types.js";
import {
  IDEMPOTENT,
  READ_ONLY,
  DESTRUCTIVE,
} from "../../../../utils/annotations.js";
import { progressFactory } from "../../../../progress/index.js";
import { escapeQualifiedTable, ValidationError } from "../../../../utils/validators.js";
import {
  checkTablesExist,
  formatMaintenanceResult,
  getTableColumnLists,
} from "./maintenance-helpers.js";

const HISTOGRAM_CONCURRENCY = 4;

function dedupeTables(tables: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const t of tables) {
    if (t === "") continue;
    const key = t.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(t);
    }
  }
  return result;
}

async function runAnalyzeHistograms(
  adapter: MySQLAdapter,
  validTables: string[],
  modifier: string,
  reporter: ReturnType<typeof progressFactory.create>,
): Promise<Record<string, unknown>[]> {
  const columnLists = await getTableColumnLists(adapter, validTables);
  const total = validTables.length;
  const rows: Record<string, unknown>[] = [];
  let cursor = 0;
  const worker = async (): Promise<void> => {
    const idx = cursor++;
    if (idx >= total) return;
    const tbl = validTables[idx];
    if (tbl !== undefined) {
      const cols = columnLists.get(tbl) ?? "";
      reporter?.progress(idx, total, `Analyzing table: ${tbl}`);
      const query = `ANALYZE ${modifier}TABLE ${escapeQualifiedTable(tbl)} UPDATE HISTOGRAM ON ${cols}`;
      const result = await adapter.rawQuery(query);
      if (result.rows) {
        rows.push(...result.rows);
      }
    }
    return worker();
  };
  await Promise.all(
    Array.from({ length: Math.min(HISTOGRAM_CONCURRENCY, total) }, () => worker()),
  );
  return rows;
}

export function createOptimizeTableTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_optimize_table",
    title: "MySQL Optimize Table",
    description: "Optimize tables to reclaim unused space and defragment data.",
    group: "admin",
    inputSchema: OptimizeTableSchemaBase,
    outputSchema: OptimizeTableOutputSchema,
    requiredScopes: ["admin"],
    annotations: IDEMPOTENT,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { tables, local } = OptimizeTableSchema.parse(params);
        const check = await checkTablesExist(adapter, tables);
        if (check.errorResponse) return check.errorResponse;

        const uniqueTables = dedupeTables(tables);
        const tableList = uniqueTables.map(escapeQualifiedTable).join(", ");
        const reporter = progressFactory.create(_context.progressToken);
        reporter?.start(1, `Optimizing tables: ${uniqueTables.join(", ")}...`);

        const modifier = local ? "LOCAL " : "";
        const result = await adapter.rawQuery(`OPTIMIZE ${modifier}TABLE ${tableList}`);
        reporter?.complete();
        await reporter?.flush();
        return formatMaintenanceResult(result.rows ?? []);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createAnalyzeTableTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_analyze_table",
    title: "MySQL Analyze Table",
    description:
      "Analyze tables to update index statistics for the query optimizer.",
    group: "admin",
    inputSchema: AnalyzeTableSchemaBase,
    outputSchema: AnalyzeTableOutputSchema,
    requiredScopes: ["admin"],
    annotations: IDEMPOTENT,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { tables, local, update_histograms } = AnalyzeTableSchema.parse(params);
        const check = await checkTablesExist(adapter, tables);
        if (check.errorResponse) return check.errorResponse;

        const rows: Record<string, unknown>[] = [];
        const reporter = progressFactory.create(_context.progressToken);
        const modifier = local ? "LOCAL " : "";
        const validTables = dedupeTables(tables);

        if (!update_histograms) {
          if (validTables.length > 0) {
            reporter?.progress(0, validTables.length, `Analyzing ${String(validTables.length)} table(s)`);
            const tableList = validTables.map(escapeQualifiedTable).join(", ");
            const result = await adapter.rawQuery(`ANALYZE ${modifier}TABLE ${tableList}`);
            if (result.rows) {
              rows.push(...result.rows);
            }
          }
        } else {
          const histRows = await runAnalyzeHistograms(
            adapter,
            validTables,
            modifier,
            reporter,
          );
          rows.push(...histRows);
        }
        reporter?.complete();
        await reporter?.flush();
        return formatMaintenanceResult(rows);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createCheckTableTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_check_table",
    title: "MySQL Check Table",
    description: "Check tables for errors.",
    group: "admin",
    inputSchema: CheckTableSchemaBase,
    outputSchema: CheckTableOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { tables, option } = CheckTableSchema.parse(params);
        const check = await checkTablesExist(adapter, tables);
        if (check.errorResponse) return check.errorResponse;

        const optionClause = option ? ` ${option}` : "";
        const rows: Record<string, unknown>[] = [];
        const validTables = dedupeTables(tables);
        const reporter = progressFactory.create(_context.progressToken);
        if (validTables.length > 0) {
          reporter?.progress(0, validTables.length, `Checking ${String(validTables.length)} table(s)`);
          const tableList = validTables.map((t) => escapeQualifiedTable(t)).join(", ");
          // Use rawQuery - CHECK TABLE not supported in prepared statement protocol
          const result = await adapter.rawQuery(`CHECK TABLE ${tableList}${optionClause}`);
          if (result.rows) {
            rows.push(...result.rows);
          }
        }
        reporter?.complete();
        await reporter?.flush();
        return formatMaintenanceResult(rows);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createRepairTableTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_repair_table",
    title: "MySQL Repair Table",
    description: "Repair corrupted tables (MyISAM only).",
    group: "admin",
    inputSchema: RepairTableSchemaBase,
    outputSchema: RepairTableOutputSchema,
    requiredScopes: ["admin"],
    annotations: IDEMPOTENT,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { tables, quick } = RepairTableSchema.parse(params);
        const check = await checkTablesExist(adapter, tables);
        if (check.errorResponse) return check.errorResponse;

        const uniqueTables = dedupeTables(tables);
        const tableList = uniqueTables.map(escapeQualifiedTable).join(", ");
        const quickClause = quick ? " QUICK" : "";
        const reporter = progressFactory.create(_context.progressToken);
        reporter?.start(1, `Repairing tables: ${uniqueTables.join(", ")}...`);

        const result = await adapter.rawQuery(
          `REPAIR TABLE ${tableList}${quickClause}`,
        );
        reporter?.complete();
        await reporter?.flush();
        return formatMaintenanceResult(result.rows ?? []);
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createFlushTablesTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_flush_tables",
    title: "MySQL Flush Tables",
    description: "Flush tables to ensure data is written to disk.",
    group: "admin",
    inputSchema: FlushTablesSchemaBase,
    outputSchema: FlushTablesOutputSchema,
    requiredScopes: ["admin"],
    annotations: IDEMPOTENT,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { tables, withReadLock, forExport } = FlushTablesSchema.parse(params);
        if (withReadLock || forExport) {
          throw new ValidationError(
            "FLUSH TABLES WITH READ LOCK and FOR EXPORT acquire session-scoped locks that cannot be safely held or released across pooled connections.",
          );
        }

        if (tables && tables.length > 0) {
          const check = await checkTablesExist(adapter, tables);
          if (check.notFound.length > 0) {
            const validTables = tables.filter((t) => check.foundTables.has(t));
            if (validTables.length > 0) {
              const validList = validTables.map(escapeQualifiedTable).join(", ");
              await adapter.executeQuery(`FLUSH TABLES ${validList}`);
            }
            return withTokenEstimate({
              success: false,
              error: `Tables not found: ${check.notFound.join(", ")}`,
              code: "MAINTENANCE_ERROR",
              category: ErrorCategory.RESOURCE,
              recoverable: false,
              details: {
                notFound: check.notFound,
                flushed: validTables,
              },
            });
          }

          const tableList = tables.map(escapeQualifiedTable).join(", ");
          await adapter.executeQuery(`FLUSH TABLES ${tableList}`);
        } else {
          await adapter.executeQuery("FLUSH TABLES");
        }

        return withTokenEstimate({ success: true, data: {} });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

export function createKillQueryTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_kill_query",
    title: "MySQL Kill Query",
    description: "Kill a running query or connection.",
    group: "admin",
    inputSchema: KillQuerySchemaBase,
    outputSchema: KillQueryOutputSchema,
    requiredScopes: ["admin"],
    annotations: DESTRUCTIVE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { processId, connection } = KillQuerySchema.parse(params);
        const killType = connection ? "CONNECTION" : "QUERY";
        await adapter.executeQuery(`KILL ${killType} ${processId}`);
        return withTokenEstimate({
          success: true,
          data: { killed: processId, type: killType },
        });
      } catch (error) {
        if (error instanceof ZodError) {
          return formatHandlerErrorResponse(error);
        }
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Unknown thread id")) {
          return withTokenEstimate({
            success: false,
            error: `Process ID ${/\d+/.exec(message)?.[0] ?? "unknown"} not found`,
            code: "KILL_ERROR",
            category: ErrorCategory.RESOURCE,
            recoverable: false,
          });
        }
        if (message.includes("You are not owner of thread")) {
          return withTokenEstimate({
            success: false,
            error: escapeSinglePercent(sanitizeLogText(`Permission denied: ${message}`)),
            code: "KILL_ERROR",
            category: ErrorCategory.PERMISSION,
            suggestion: "Ensure you have the PROCESS or SUPER privilege, or own the thread you are trying to kill.",
            recoverable: false,
          });
        }
        return formatHandlerErrorResponse(error);
      }
    },
  };
}
