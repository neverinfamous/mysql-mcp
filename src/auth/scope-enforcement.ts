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

const DB_ARG_KEYS = [
  "database",
  "schema",
  "databaseName",
  "schemaName",
  "db",
  "dbName",
  "schema_name",
  "database_name",
  "targetDatabase",
  "sourceDatabase",
  "schemas",
  "includeSchemas",
  "includeSchema",
] as const;

const TABLE_ARG_KEYS = [
  "table",
  "tableName",
  "tbl",
  "table_name",
  "tables",
  "collection",
  "view",
  "viewName",
  "sourceTable",
  "targetTable",
] as const;

const NON_TABLE_NAME_TOOLS = new Set([
  "mysql_show_status",
  "mysql_show_variables",
  "mysql_event_list",
  "mysql_event_status",
  "mysql_event_create",
  "mysql_event_alter",
  "mysql_event_drop",
  "mysql_create_index",
  "mysql_doc_create_index",
  "mysql_doc_drop_index",
  "mysql_fulltext_create",
  "mysql_fulltext_drop",
  "mysql_spatial_create_index",
  "mysql_create_schema",
  "mysql_drop_schema",
  "mysql_create_trigger",
  "mysql_drop_trigger",
  "mysql_role_new",
  "mysql_role_drop",
  "mysql_role_grants",
  "mysql_user_roles",
  "mysql_security_user_privileges",
]);

function extractStrings(val: unknown): string[] {
  if (typeof val === "string" && val.trim() !== "") return [val.trim()];
  if (Array.isArray(val)) return val.flatMap(extractStrings);
  if (isRecord(val)) {
    const out: string[] = [];
    for (const nested of ["name", "table", "tableName", "collection", "view", "viewName"]) {
      const v = val[nested];
      if (typeof v === "string" && v.trim() !== "") out.push(v.trim());
    }
    return out;
  }
  return [];
}

function extractSqlStrings(val: unknown): string[] {
  if (typeof val === "string" && val.trim() !== "") return [val.trim()];
  if (Array.isArray(val)) return val.flatMap(extractSqlStrings);
  if (isRecord(val)) {
    const out: string[] = [];
    for (const nested of ["sql", "query", "statement"]) {
      const v = val[nested];
      if (typeof v === "string" && v.trim() !== "") out.push(v.trim());
    }
    return out;
  }
  return [];
}

function collectExplicitDatabases(args: Record<string, unknown>, toolName?: string): string[] {
  const explicitDbs: string[] = [];
  const seenDbs = new Set<string>();
  const addDb = (raw: string): void => {
    const db = unquoteIdent(raw);
    if (db !== "" && !seenDbs.has(db)) {
      seenDbs.add(db);
      explicitDbs.push(db);
    }
  };
  for (const key of DB_ARG_KEYS) {
    const val = args[key];
    if (typeof val === "string" && val.trim() !== "") addDb(val);
  }
  if (toolName === "mysql_security_sensitive_tables") {
    for (const dbAlias of ["table", "tableName"]) {
      extractStrings(args[dbAlias]).forEach(addDb);
    }
  } else if (toolName === "mysql_create_schema" || toolName === "mysql_drop_schema") {
    extractStrings(args["name"]).forEach(addDb);
  }
  for (const extraDbKey of ["schemas", "includeSchemas", "includeSchema"]) {
    extractStrings(args[extraDbKey]).forEach(addDb);
  }
  return explicitDbs;
}

function collectArgTableTargets(args: Record<string, unknown>, toolName?: string): ResourceTarget[] {
  const targets: ResourceTarget[] = [];
  const pushTableTarget = (raw: string): void => {
    const parsed = parseQualifiedName(raw);
    if (parsed !== null) {
      targets.push(
        parsed.database !== undefined
          ? { database: parsed.database, table: parsed.table }
          : { table: parsed.table },
      );
    }
  };
  for (const key of TABLE_ARG_KEYS) {
    if (toolName === "mysql_security_sensitive_tables" && (key === "table" || key === "tableName")) {
      continue;
    }
    extractStrings(args[key]).forEach(pushTableTarget);
  }
  if (toolName === "mysql_create_trigger" || toolName === "mysql_drop_trigger") {
    for (const tName of [...extractStrings(args["name"]), ...extractStrings(args["triggerName"]), ...extractStrings(args["otherTrigger"])]) {
      const parsed = parseQualifiedName(tName);
      if (parsed?.database !== undefined) targets.push({ database: parsed.database });
    }
  } else if (toolName !== undefined && !NON_TABLE_NAME_TOOLS.has(toolName)) {
    const isViewOp = toolName === "mysql_create_view" || toolName === "mysql_drop_view" || toolName === "mysql_list_views";
    if (targets.length === 0 || isViewOp) extractStrings(args["name"]).forEach(pushTableTarget);
  } else if (toolName === undefined && targets.length === 0) {
    extractStrings(args["name"]).forEach(pushTableTarget);
  }
  return targets;
}

function extractArgTargets(
  args: Record<string, unknown>,
  toolName?: string,
): {
  targets: ResourceTarget[];
  explicitDb: string | undefined;
  hasDynamicOrGlobal: boolean;
} {
  const explicitDbs = collectExplicitDatabases(args, toolName);
  const targets = collectArgTableTargets(args, toolName);
  const sqlKeys = ["query", "sql", "statement", "statements", "queries", "sqls", "ddlQuery"];
  if (toolName === "mysql_create_view" || toolName === "mysql_create_trigger") sqlKeys.push("definition");
  if (toolName === "mysql_create_trigger") sqlKeys.push("body");

  for (const sqlKey of sqlKeys) {
    for (const sqlVal of extractSqlStrings(args[sqlKey])) {
      const extracted = extractSqlTargets(sqlVal);
      if (extracted.hasDynamicOrGlobal) {
        return { targets, explicitDb: explicitDbs[0], hasDynamicOrGlobal: true };
      }
      targets.push(...extracted.targets);
    }
  }
  if (targets.length === 0) {
    explicitDbs.forEach((db) => targets.push({ database: db }));
  } else {
    const allQualified = targets.every((t) => t.database !== undefined);
    explicitDbs.forEach((db, idx) => {
      if (!targets.some((t) => t.database === db) && (idx > 0 || allQualified)) {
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
  const { targets, explicitDb, hasDynamicOrGlobal } = extractArgTargets(
    argRecord,
    toolName,
  );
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
