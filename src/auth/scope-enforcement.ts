/**
 * mysql-mcp - Tool Call Scope Enforcement
 *
 * Enforces standard, database (`db:*`), and table (`table:*:*`) OAuth scopes
 * against tool invocations using structured arguments and SQL references.
 */

import {
  SCOPES,
  SCOPE_PATTERNS,
  hasDatabaseScope,
  hasScope,
  hasTableScope,
} from "./scopes.js";
import { getRequiredScope } from "./scope-map.js";
import {
  type ResourceTarget,
  unquoteIdent,
  parseQualifiedName,
  extractSqlTargets,
} from "./sql-target-extractor.js";

/** Result of tool call authorization check */
export interface ScopeAuthorizationResult {
  allowed: boolean;
  requiredScope: string;
  reason?: string;
}

const RESTRICTED_WITHOUT_SQL_PARSER = new Set<string>(["mysql_execute_code"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractArgTargets(args: Record<string, unknown>): {
  targets: ResourceTarget[];
  explicitDb: string | undefined;
  hasDynamicOrGlobal: boolean;
} {
  const dbKeys = [
    "database",
    "schema",
    "databaseName",
    "schemaName",
    "db",
    "targetDatabase",
    "sourceDatabase",
  ];
  const explicitDbs: string[] = [];
  const seenDbs = new Set<string>();
  for (const key of dbKeys) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      const db = unquoteIdent(val);
      if (!seenDbs.has(db)) {
        seenDbs.add(db);
        explicitDbs.push(db);
      }
    }
  }
  const targets: ResourceTarget[] = [];
  const tableKeys = [
    "table",
    "tableName",
    "collection",
    "view",
    "viewName",
    "sourceTable",
    "targetTable",
  ];
  for (const key of tableKeys) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") {
      const parsed = parseQualifiedName(val);
      if (parsed !== null) {
        targets.push(
          parsed.database !== undefined
            ? { database: parsed.database, table: parsed.table }
            : { table: parsed.table },
        );
      }
    }
  }
  for (const sqlKey of ["query", "sql", "statement"]) {
    const sqlVal = args[sqlKey];
    if (typeof sqlVal === "string" && sqlVal.trim() !== "") {
      const extracted = extractSqlTargets(sqlVal);
      if (extracted.hasDynamicOrGlobal) {
        return {
          targets,
          explicitDb: explicitDbs[0],
          hasDynamicOrGlobal: true,
        };
      }
      targets.push(...extracted.targets);
    }
  }
  if (targets.length === 0) {
    for (const db of explicitDbs) {
      targets.push({ database: db });
    }
  } else {
    const allQualified = targets.every((t) => t.database !== undefined);
    explicitDbs.forEach((db, idx) => {
      const alreadyMatched = targets.some((t) => t.database === db);
      if (!alreadyMatched && (idx > 0 || allQualified)) {
        targets.push({ database: db });
      }
    });
  }
  return { targets, explicitDb: explicitDbs[0], hasDynamicOrGlobal: false };
}

function checkTargetScope(
  grantedScopes: string[],
  target: ResourceTarget,
  fallbackDb: string | undefined,
): ScopeAuthorizationResult | null {
  const db = target.database ?? fallbackDb;
  if (db === undefined || db === "") {
    return {
      allowed: false,
      requiredScope: target.table !== undefined ? `table:*:${target.table}` : "db:*",
      reason: "Cannot determine target database for scoped token",
    };
  }
  if (target.table !== undefined && target.table !== "") {
    if (!hasTableScope(grantedScopes, db, target.table)) {
      const req = `table:${db}:${target.table}`;
      return {
        allowed: false,
        requiredScope: req,
        reason: `Insufficient table scope. Required: ${req}`,
      };
    }
    return null;
  }
  if (!hasDatabaseScope(grantedScopes, db)) {
    const req = `db:${db}`;
    return {
      allowed: false,
      requiredScope: req,
      reason: `Insufficient database scope. Required: ${req}`,
    };
  }
  return null;
}

/**
 * Authorize a tool call against granted OAuth scopes.
 * Enforces standard action scopes plus fail-closed `db:*` / `table:*:*` scopes
 * when resource-scoped claims are present (unless `full` or `admin` is granted).
 */
export function authorizeToolCallScope(
  grantedScopes: string[],
  toolName: string,
  args?: unknown,
  defaultDatabase?: string,
): ScopeAuthorizationResult {
  const requiredScope = getRequiredScope(toolName);
  if (!hasScope(grantedScopes, requiredScope)) {
    return {
      allowed: false,
      requiredScope,
      reason: `Insufficient scope. Required: ${requiredScope}`,
    };
  }
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return { allowed: true, requiredScope };
  }
  const hasResourceRestrictions = grantedScopes.some(
    (s) => SCOPE_PATTERNS.DATABASE.test(s) || SCOPE_PATTERNS.TABLE.test(s),
  );
  if (!hasResourceRestrictions) {
    return { allowed: true, requiredScope };
  }
  if (RESTRICTED_WITHOUT_SQL_PARSER.has(toolName)) {
    return {
      allowed: false,
      requiredScope: SCOPES.ADMIN,
      reason: `Tool '${toolName}' requires unrestricted admin scope when db/table restrictions are active`,
    };
  }
  const argRecord = isRecord(args) ? args : {};
  const { targets, explicitDb, hasDynamicOrGlobal } = extractArgTargets(argRecord);
  if (hasDynamicOrGlobal) {
    return {
      allowed: false,
      requiredScope: SCOPES.ADMIN,
      reason: "Dynamic or global SQL requires unrestricted admin scope",
    };
  }
  const fallbackDb = explicitDb ?? (defaultDatabase !== "" ? defaultDatabase : undefined);
  if (targets.length === 0) {
    const dbFailure = checkTargetScope(grantedScopes, {}, fallbackDb);
    return dbFailure ?? { allowed: true, requiredScope };
  }
  for (const target of targets) {
    const failure = checkTargetScope(grantedScopes, target, fallbackDb);
    if (failure !== null) {
      return failure;
    }
  }
  return { allowed: true, requiredScope };
}
