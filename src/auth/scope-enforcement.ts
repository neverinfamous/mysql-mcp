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
import { isRecord } from "../utils/type-guards.js";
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

const NESTED_TABLE_KEYS = ["name", "table", "tableName", "tbl", "table_name", "collection", "view", "viewName"] as const;
const NESTED_SQL_KEYS = ["sql", "query", "statement", "statements", "queries", "sqls", "ddlQuery"] as const;
const EXTRA_DB_KEYS = ["schemas", "includeSchemas", "includeSchema"] as const;
const SENSITIVE_DB_ALIASES = ["table", "tableName"] as const;
const BASE_SQL_ARG_KEYS = ["query", "sql", "statement", "statements", "queries", "sqls", "ddlQuery"] as const;
const VIEW_SQL_ARG_KEYS = [...BASE_SQL_ARG_KEYS, "definition"] as const;
const TRIGGER_SQL_ARG_KEYS = [...BASE_SQL_ARG_KEYS, "definition", "body"] as const;

const RESTRICTED_WITHOUT_SQL_PARSER = new Set<string>(["mysql_execute_code"]);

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
  "mysql_fulltext_create",
  "mysql_fulltext_drop",
  "mysql_spatial_create_index",
  "mysql_create_schema",
  "mysql_drop_schema",
  "mysql_create_trigger",
  "mysql_drop_trigger",
  "mysql_role_create",
  "mysql_role_drop",
  "mysql_role_grants",
  "mysql_user_roles",
  "mysql_security_user_privileges",
]);

const PURE_SQL_TOOLS = new Set([
  "mysql_read_query",
  "mysql_write_query",
  "mysql_transaction_execute",
  "mysql_transaction_begin",
  "mysql_transaction_commit",
  "mysql_transaction_rollback",
]);

const MAX_JSON_UNWRAP_CHARS = 100_000;
const MAX_SQL_SCOPE_CHARS = 200_000;

function tryUnwrapJsonString(raw: string, depth: number): unknown {
  if (depth >= 4) return raw;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_JSON_UNWRAP_CHARS ||
    (!trimmed.startsWith("{") && !trimmed.startsWith("["))
  ) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : raw;
  } catch {
    return raw;
  }
}

function extractStrings(val: unknown, depth = 0): string[] {
  if (depth > 4) return [];
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return [];
    const unwrapped = tryUnwrapJsonString(trimmed, depth);
    if (unwrapped !== trimmed) {
      return extractStrings(unwrapped, depth + 1);
    }
    return [trimmed];
  }
  if (Array.isArray(val)) return val.flatMap((item) => extractStrings(item, depth + 1));
  if (isRecord(val)) {
    const out: string[] = [];
    for (const nested of NESTED_TABLE_KEYS) {
      if (val[nested] !== undefined) out.push(...extractStrings(val[nested], depth + 1));
    }
    return out;
  }
  return [];
}

function extractSqlStrings(val: unknown, depth = 0): string[] {
  if (depth > 4) return [];
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return [];
    const unwrapped = tryUnwrapJsonString(trimmed, depth);
    if (unwrapped !== trimmed) {
      return extractSqlStrings(unwrapped, depth + 1);
    }
    return [trimmed];
  }
  if (Array.isArray(val)) return val.flatMap((item) => extractSqlStrings(item, depth + 1));
  if (isRecord(val)) {
    const out: string[] = [];
    for (const nested of NESTED_SQL_KEYS) {
      if (val[nested] !== undefined) out.push(...extractSqlStrings(val[nested], depth + 1));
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
    for (const dbAlias of SENSITIVE_DB_ALIASES) {
      if (args[dbAlias] !== undefined) extractStrings(args[dbAlias]).forEach(addDb);
    }
  } else if (toolName === "mysql_create_schema" || toolName === "mysql_drop_schema") {
    if (args["name"] !== undefined) extractStrings(args["name"]).forEach(addDb);
  }
  for (const extraDbKey of EXTRA_DB_KEYS) {
    if (args[extraDbKey] !== undefined) extractStrings(args[extraDbKey]).forEach(addDb);
  }
  return explicitDbs;
}

function collectArgTableTargets(args: Record<string, unknown>, toolName?: string): ResourceTarget[] {
  const targets: ResourceTarget[] = [];
  if (toolName !== undefined && PURE_SQL_TOOLS.has(toolName)) {
    return targets;
  }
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
    if (args[key] !== undefined) extractStrings(args[key]).forEach(pushTableTarget);
  }
  if (toolName === "mysql_create_trigger" || toolName === "mysql_drop_trigger") {
    for (const k of ["name", "triggerName", "otherTrigger"] as const) {
      if (args[k] === undefined) continue;
      for (const tName of extractStrings(args[k])) {
        const parsed = parseQualifiedName(tName);
        if (parsed?.database !== undefined) targets.push({ database: parsed.database });
      }
    }
  } else if (toolName !== undefined && !NON_TABLE_NAME_TOOLS.has(toolName)) {
    const isViewOp = toolName === "mysql_create_view" || toolName === "mysql_drop_view" || toolName === "mysql_list_views";
    if ((targets.length === 0 || isViewOp) && args["name"] !== undefined) {
      extractStrings(args["name"]).forEach(pushTableTarget);
    }
  } else if (toolName === undefined && targets.length === 0 && args["name"] !== undefined) {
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
  const sqlKeys =
    toolName === "mysql_create_trigger"
      ? TRIGGER_SQL_ARG_KEYS
      : toolName === "mysql_create_view"
        ? VIEW_SQL_ARG_KEYS
        : BASE_SQL_ARG_KEYS;

  for (const sqlKey of sqlKeys) {
    if (args[sqlKey] === undefined) continue;
    for (const sqlVal of extractSqlStrings(args[sqlKey])) {
      if (sqlVal.length > MAX_SQL_SCOPE_CHARS) {
        return { targets, explicitDb: explicitDbs[0], hasDynamicOrGlobal: true };
      }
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

const NON_DB_RESOURCE_URIS = new Set([
  "mysql://capabilities",
  "mysql://pool",
  "mysql://insights",
]);

const SCHEMA_SCOPED_RESOURCE_URIS = new Set([
  "mysql://schema",
  "mysql://tables",
  "mysql://indexes",
  "mysql://docstore",
  "mysql://spatial",
  "mysql://events",
]);

/**
 * Return true when granted scopes include db:* or table:*:* restrictions
 * without full/admin bypass privileges.
 */
export function hasResourceScopeRestrictions(grantedScopes: string[]): boolean {
  if (grantedScopes.includes(SCOPES.FULL) || grantedScopes.includes(SCOPES.ADMIN)) {
    return false;
  }
  return grantedScopes.some(
    (s) => SCOPE_PATTERNS.DATABASE.test(s) || SCOPE_PATTERNS.TABLE.test(s),
  );
}

/**
 * Authorize an MCP resource read or subscription URI against granted OAuth scopes.
 * Enforces `admin` on `mysql://audit`, `read` globally, table/DB checks on `mysql://table/*`,
 * and database-level scope enforcement on all DB-querying `mysql://` resources.
 */
export function authorizeResourceScope(
  grantedScopes: string[],
  uri: string,
  defaultDatabase?: string,
): ScopeAuthorizationResult {
  if (uri === "mysql://audit") {
    return hasScope(grantedScopes, SCOPES.ADMIN)
      ? { allowed: true, requiredScope: SCOPES.ADMIN }
      : {
          allowed: false,
          requiredScope: SCOPES.ADMIN,
          reason: "Audit resource requires admin scope",
        };
  }

  if (!hasScope(grantedScopes, SCOPES.READ)) {
    const reason = uri.toLowerCase().startsWith("skill://")
      ? "Bundled skills require read scope"
      : "Reading MCP resources requires read scope";
    return { allowed: false, requiredScope: SCOPES.READ, reason };
  }

  if (uri.startsWith("mysql://table/")) {
    let tableName = uri.slice("mysql://table/".length);
    try {
      tableName = decodeURIComponent(tableName);
    } catch {
      // Keep raw segment if malformed percent-encoding
    }
    return authorizeToolCallScope(
      grantedScopes,
      "mysql_describe_table",
      { table: tableName },
      defaultDatabase,
    );
  }

  if (SCHEMA_SCOPED_RESOURCE_URIS.has(uri)) {
    return authorizeToolCallScope(
      grantedScopes,
      "mysql_list_tables",
      {},
      defaultDatabase,
    );
  }

  if (uri.startsWith("mysql://") && !NON_DB_RESOURCE_URIS.has(uri)) {
    if (hasResourceScopeRestrictions(grantedScopes)) {
      return {
        allowed: false,
        requiredScope: SCOPES.READ,
        reason: `Database/table scope restrictions do not permit server-wide resource ${uri}`,
      };
    }
    return { allowed: true, requiredScope: SCOPES.READ };
  }

  return { allowed: true, requiredScope: SCOPES.READ };
}
