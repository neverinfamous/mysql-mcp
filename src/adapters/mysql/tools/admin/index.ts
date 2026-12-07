/**
 * MySQL Admin, Monitoring & Backup Tools
 *
 * Database administration, monitoring, and backup operations.
 * 23 tools total (9 admin + 7 monitoring + 7 backup).
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ToolDefinition } from "../../../../types/index.js";

import {
  createOptimizeTableTool,
  createAnalyzeTableTool,
  createCheckTableTool,
  createRepairTableTool,
  createFlushTablesTool,
  createKillQueryTool,
} from "./maintenance.js";

import {
  createShowProcesslistTool,
  createShowStatusTool,
  createShowVariablesTool,
  createInnodbStatusTool,
  createReplicationStatusTool,
  createPoolStatsTool,
  createServerHealthTool,
} from "./monitoring/index.js";

import {
  createExportTableTool,
  createImportDataTool,
  createCreateDumpTool,
  createRestoreDumpTool,
} from "./backup.js";

import {
  createAuditListBackupsTool,
  createAuditRestoreBackupTool,
  createAuditDiffBackupTool,
} from "./audit-backup.js";

import { createAuditSearchTool } from "./audit-search.js";

import { createAppendInsightTool } from "./insights.js";
import { createServerConfigTool } from "./server-config.js";

/**
 * Get admin tools
 */
export function getAdminTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createOptimizeTableTool(adapter),
    createAnalyzeTableTool(adapter),
    createCheckTableTool(adapter),
    createRepairTableTool(adapter),
    createFlushTablesTool(adapter),
    createKillQueryTool(adapter),
    createAppendInsightTool(),
    createServerConfigTool(),
    createAuditSearchTool(adapter),
  ];
}

/**
 * Get monitoring tools
 */
export function getMonitoringTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createShowProcesslistTool(adapter),
    createShowStatusTool(adapter),
    createShowVariablesTool(adapter),
    createInnodbStatusTool(adapter),
    createReplicationStatusTool(adapter),
    createPoolStatsTool(adapter),
    createServerHealthTool(adapter),
  ];
}

/**
 * Get backup tools
 */
export function getBackupTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    createExportTableTool(adapter),
    createImportDataTool(adapter),
    createCreateDumpTool(adapter),
    createRestoreDumpTool(adapter),
    createAuditListBackupsTool(adapter),
    createAuditRestoreBackupTool(adapter),
    createAuditDiffBackupTool(adapter),
  ];
}
