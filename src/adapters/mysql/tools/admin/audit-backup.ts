/**
 * MySQL Admin Tools - Audit Backups
 *
 * Exposes the Audit Subsystem's pre-mutation snapshots to the agent.
 */

import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { READ_ONLY, WRITE } from "../../../../utils/annotations.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { hasResourceScopeRestrictions } from "../../../../auth/scope-enforcement.js";
import { hasDatabaseScope, hasTableScope } from "../../../../auth/scopes.js";
import { InsufficientScopeError } from "../../../../auth/errors.js";
import { escapeIdentifier, parseQualifiedTable } from "../../../../utils/validators.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { redactSqlCredentials } from "../../../../utils/sql-secret-redactor.js";
import { progressFactory } from "../../../../progress/index.js";
import {
  AuditListBackupsOutputSchema,
  AuditRestoreBackupOutputSchema,
  AuditDiffBackupOutputSchema,
  AuditListBackupsSchemaBase,
  AuditRestoreBackupSchemaBase,
  AuditDiffBackupSchemaBase,
  AuditListBackupsSchema,
  AuditRestoreBackupSchema,
  AuditDiffBackupSchema,
} from "../../schemas/index.js";

function consumeQuotedSegment(
  sql: string,
  startIdx: number,
  quoteChar: string,
  allowBackslash: boolean,
): number {
  let i = startIdx + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (allowBackslash && ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      if (sql[i + 1] === quoteChar) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return i;
}

/**
 * Split multi-statement SQL script on unquoted top-level semicolons,
 * preserving string literals, backtick identifiers, and comments.
 */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      i = consumeQuotedSegment(sql, i, ch, ch !== "`");
      continue;
    }
    if (ch === "-" && next === "-" && (i + 2 >= sql.length || /\s/.test(sql[i + 2] ?? ""))) {
      const nl = sql.indexOf("\n", i + 2);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "#") {
      const nl = sql.indexOf("\n", i + 1);
      i = nl === -1 ? sql.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      continue;
    }
    if (ch === ";") {
      const stmt = sql.slice(start, i).trim();
      if (stmt.length > 0) statements.push(stmt);
      start = i + 1;
    }
    i++;
  }

  const tail = sql.slice(start).trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}



function resolveSnapshotTargetScope(
  adapter: MySQLAdapter,
  target: string,
  schemaName?: string,
): { db: string | undefined; table: string } {
  try {
    const parsed = parseQualifiedTable(target);
    const db = parsed.schema ?? schemaName ?? adapter.getDefaultDatabase?.();
    return { db: db !== "" ? db : undefined, table: parsed.table };
  } catch {
    return { db: schemaName !== "" ? schemaName : undefined, table: target };
  }
}

function isSnapshotAuthorized(
  adapter: MySQLAdapter,
  target: string,
  schemaName?: string,
  toolName?: string,
): { allowed: boolean; requiredScope?: string } {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated || !hasResourceScopeRestrictions(authCtx.scopes)) {
    return { allowed: true };
  }
  const { db, table } = resolveSnapshotTargetScope(adapter, target, schemaName);
  if (db === undefined) {
    return { allowed: false, requiredScope: `table:*:${table}` };
  }
  if (toolName === "mysql_drop_schema") {
    if (!hasDatabaseScope(authCtx.scopes, db)) {
      return { allowed: false, requiredScope: `db:${db}` };
    }
    return { allowed: true };
  }
  if (!hasTableScope(authCtx.scopes, db, table)) {
    return { allowed: false, requiredScope: `table:${db}:${table}` };
  }
  return { allowed: true };
}

export function createAuditListBackupsTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_audit_list_backups",
    title: "MySQL Audit List Backups",
    description:
      "List available pre-mutation snapshots captured before destructive operations.",
    group: "backup",
    inputSchema: AuditListBackupsSchemaBase,
    outputSchema: AuditListBackupsOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { limit, target } = AuditListBackupsSchema.parse(params);

        const backupManager = adapter.getBackupManager();
        if (!backupManager) {
          return withTokenEstimate({
            success: false,
            error: "Backup Manager is not enabled or available",
            code: "NOT_SUPPORTED",
            category: "config",
            recoverable: false,
          });
        }

        const snapshots = await backupManager.listSnapshots();

        let filtered = snapshots.filter(
          (s) => isSnapshotAuthorized(adapter, s.target, s.schema, s.tool).allowed,
        );
        if (target) {
          filtered = filtered.filter((s) => s.target === target);
        }

        return withTokenEstimate({
          success: true,
          data: {
            backups: sanitizeLogValue(filtered.slice(0, limit)),
            total: filtered.length,
          }
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

async function executeRestoreStatements(
  adapter: MySQLAdapter,
  statements: string[],
  filename: string,
  progressToken: RequestContext["progressToken"],
): Promise<void> {
  const reporter = progressFactory.create(progressToken);
  reporter?.start(statements.length, `Restoring snapshot ${filename}...`);

  const transactionId = await adapter.beginTransaction();
  const conn = adapter.getTransactionConnection(transactionId);
  if (!conn) {
    await adapter.rollbackTransaction(transactionId).catch((rollbackErr: unknown) => {
      logger.warn("Failed to rollback transaction after connection acquisition failure", {
        transactionId,
        error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      });
    });
    throw new Error("Failed to acquire transaction connection for restore.");
  }

  try {
    // [SIDE-EFFECT]: Sequential execution on one transaction connection is required; MySQL DDL triggers implicit commits so rollback cannot undo prior DDL.
    await statements.reduce(
      (chain, stmt, i) =>
        chain.then(async () => {
          if (!stmt) return;
          reporter?.progress(i, statements.length, `Executing statement ${i + 1}/${statements.length}`);
          await adapter.executeOnConnection(conn, stmt);
        }),
      Promise.resolve(),
    );
    await adapter.commitTransaction(transactionId);
    reporter?.complete();
  } catch (restoreErr) {
    await adapter.rollbackTransaction(transactionId).catch((rollbackErr: unknown) => {
      logger.warn("Failed to rollback transaction during audit restore cleanup", {
        transactionId,
        error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
      });
    });
    throw restoreErr;
  }
}

export function createAuditRestoreBackupTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_audit_restore_backup",
    title: "MySQL Audit Restore Backup",
    description: "Restore a specific pre-mutation snapshot to the database.",
    group: "backup",
    inputSchema: AuditRestoreBackupSchemaBase,
    outputSchema: AuditRestoreBackupOutputSchema,
    requiredScopes: ["admin"],
    annotations: WRITE,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { filename, includeData, dryRun } = AuditRestoreBackupSchema.parse(params);

        const backupManager = adapter.getBackupManager();
        if (!backupManager) {
          return withTokenEstimate({
            success: false,
            error: "Backup Manager is not enabled or available",
            code: "NOT_SUPPORTED",
            category: "config",
            recoverable: false,
          });
        }

        const snapshot = await backupManager.getSnapshot(filename);
        if (!snapshot) {
          return withTokenEstimate({
            success: false,
            error: `Snapshot not found or unreadable: ${filename}`,
            code: "NOT_FOUND_ERROR",
            category: "resource",
            recoverable: false,
          });
        }

        const operations = [snapshot.ddl];
        if (includeData && snapshot.data) {
          operations.push(snapshot.data);
        }

        const combinedSql = operations.join("\n\n");

        if (dryRun) {
          return withTokenEstimate({
            success: true,
            data: {
              dryRun: true,
              sql: sanitizeLogText(redactSqlCredentials(combinedSql)),
              metadata: sanitizeLogValue(snapshot.metadata),
            }
          });
        }

        const statements = splitSqlStatements(combinedSql);
        if (statements.length === 0) {
          throw new ValidationError(
            `Snapshot '${filename}' contains no executable SQL statements.`,
          );
        }

        await executeRestoreStatements(adapter, statements, filename, _context.progressToken);
        if (typeof adapter.clearSchemaCache === "function") {
          adapter.clearSchemaCache();
        }

        return withTokenEstimate({
          success: true,
          data: {
            restoredFilename: filename,
            metadata: sanitizeLogValue(snapshot.metadata),
          }
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}

async function fetchLiveObjectDdl(
  adapter: MySQLAdapter,
  target: string,
  schemaName: string | undefined,
): Promise<string> {
  try {
    const parsed = parseQualifiedTable(target);
    const currentSchema = parsed.schema ?? schemaName;
    const tableName = parsed.table;

    let dbRes = currentSchema;
    if (dbRes === undefined) {
      const defaultDb = adapter.getDefaultDatabase?.();
      if (defaultDb) {
        dbRes = defaultDb;
      } else {
        const dbRow = (await adapter.executeReadQuery("SELECT DATABASE() as db")).rows?.[0];
        const dbName = dbRow?.["db"];
        dbRes = typeof dbName === "string" ? dbName : "mysql";
      }
    }

    const escapedDb = escapeIdentifier(dbRes);
    const escapedTable = escapeIdentifier(tableName);
    const result = await adapter.executeReadQuery(
      `SHOW CREATE TABLE \`${escapedDb}\`.\`${escapedTable}\``,
    );
    const row = Array.isArray(result.rows) ? result.rows[0] : undefined;
    if (row === undefined) return "";
    if (typeof row["Create Table"] === "string") return row["Create Table"];
    if (typeof row["Create View"] === "string") return row["Create View"];
    return "";
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const errCode = isRecord(err) ? err["code"] : undefined;
    if (errMsg.includes("doesn't exist") || errMsg.includes("does not exist") || errCode === "ER_NO_SUCH_TABLE") {
      return `-- Object "${target}" does not exist in current schema`;
    }
    throw err;
  }
}

export function createAuditDiffBackupTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_audit_diff_backup",
    title: "MySQL Audit Diff Backup",
    description:
      "Compare a snapshot's DDL against the current live schema of the object.",
    group: "backup",
    inputSchema: AuditDiffBackupSchemaBase,
    outputSchema: AuditDiffBackupOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { filename } = AuditDiffBackupSchema.parse(params);

        const backupManager = adapter.getBackupManager();
        if (!backupManager) {
          return withTokenEstimate({
            success: false,
            error: "Backup Manager is not enabled or available",
            code: "NOT_SUPPORTED",
            category: "config",
            recoverable: false,
          });
        }

        const snapshot = await backupManager.getSnapshot(filename);
        if (!snapshot) {
          return withTokenEstimate({
            success: false,
            error: `Snapshot not found or unreadable: ${filename}`,
            code: "NOT_FOUND_ERROR",
            category: "resource",
            recoverable: false,
          });
        }

        const metadata = snapshot.metadata;
        const target = metadata?.target;
        if (typeof target !== "string") {
          return withTokenEstimate({
            success: false,
            error: `Invalid snapshot metadata: target is missing or invalid in ${filename}`,
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
          });
        }

        const scopeCheck = isSnapshotAuthorized(
          adapter,
          target,
          metadata?.schema,
          metadata?.tool,
        );
        if (!scopeCheck.allowed) {
          throw new InsufficientScopeError([scopeCheck.requiredScope ?? "admin"]);
        }

        const liveDdl = await fetchLiveObjectDdl(adapter, target, metadata?.schema);

        return withTokenEstimate({
          success: true,
          data: {
            snapshotDdl: sanitizeLogText(redactSqlCredentials(snapshot.ddl)),
            liveDdl: sanitizeLogText(redactSqlCredentials(liveDdl)),
            metadata: sanitizeLogValue(snapshot.metadata),
          }
        });
      } catch (err) {
        return formatHandlerErrorResponse(err);
      }
    },
  };
}
