/**
 * mysql-mcp - Tool Call Scope Enforcement
 *
 * Enforces standard, database (`db:*`), and table (`table:*:*`) OAuth scopes
 * against tool invocations using structured arguments and SQL references.
 */

import {
  SCOPES,
  getScopeProfile,
  hasDatabaseScope,
  hasScope,
  hasTableScope,
} from "./scopes.js";
import { getRequiredScope } from "./scope-map.js";
import { isRecord } from "../utils/type-guards.js";
import type { ResourceTarget } from "./sql-target-extractor.js";
import { extractArgTargets } from "./scope-arg-targets.js";

/** Result of tool call authorization check */
export interface ScopeAuthorizationResult {
  allowed: boolean;
  requiredScope: string;
  reason?: string;
}

const RESTRICTED_WITHOUT_SQL_PARSER = new Set<string>([
  "mysql_execute_code",
  "mysql_show_processlist",
  "mysql_query_stats",
  "mysql_slow_queries",
  "mysql_binlog_events",
  "mysql_role_list",
  "mysql_role_grants",
  "mysql_user_roles",
  "mysql_scheduler_status",
  "mysql_detect_query_anomalies",
  "mysql_sys_statement_summary",
  "mysql_sys_innodb_lock_waits",
  "mysql_sys_io_summary",
  "mysql_thread_stats",
  "mysql_detect_connection_spike",
  "mysql_sys_user_summary",
  "mysql_sys_host_summary",
  "mysql_sys_memory_summary",
  "mysql_sys_wait_summary",
  "proxysql_query_digest",
  "proxysql_process_list",
  "proxysql_users",
  "proxysql_query_rules",
  // [INVARIANT]: Server-wide monitoring/replication/shell/proxy/router/cluster/config tools must remain in RESTRICTED_WITHOUT_SQL_PARSER.
  "mysql_innodb_status",
  "mysqlsh_check_upgrade",
  "mysql_slave_status",
  "mysql_replication_status",
  "mysql_master_status",
  "mysql_gtid_status",
  "mysql_replication_lag",
  "proxysql_servers",
  "proxysql_connection_pool",
  "proxysql_status",
  "proxysql_runtime_status",
  "proxysql_memory_stats",
  "proxysql_global_variables",
  "mysql_router_status",
  "mysql_router_routes",
  "mysql_router_pool_status",
  "mysql_router_metadata_status",
  "mysql_router_route_status",
  "mysql_router_route_health",
  "mysql_router_route_connections",
  "mysql_router_route_destinations",
  "mysql_router_route_blocked_hosts",
  "mysql_gr_status",
  "mysql_gr_members",
  "mysql_gr_primary",
  "mysql_gr_transactions",
  "mysql_gr_flow_control",
  "mysql_cluster_status",
  "mysql_cluster_instances",
  "mysql_cluster_topology",
  "mysql_cluster_router_status",
  "mysql_cluster_switchover",
  "mysql_show_variables",
  "mysql_show_status",
  "mysql_server_health",
  "mysql_pool_stats",
  "mysql_buffer_pool_stats",
  "mysql_security_ssl_status",
  "mysql_security_firewall_status",
  "mysqlsh_version",
  "mysql_security_password_validate",
]);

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
  const profile = getScopeProfile(grantedScopes);
  if (!hasScope(grantedScopes, requiredScope)) {
    return {
      allowed: false,
      requiredScope,
      reason: `Insufficient scope. Required: ${requiredScope}`,
    };
  }
  if (profile.hasFull || profile.hasAdmin) {
    return { allowed: true, requiredScope };
  }
  if (!profile.hasResourceRestrictions) {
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

// [INVARIANT]: Any mysql:// URI omitted from both NON_DB_RESOURCE_URIS and SCHEMA_SCOPED_RESOURCE_URIS fails closed under db:*/table:*:* scopes; never add DB or server-wide URIs here.
const NON_DB_RESOURCE_URIS = new Set([
  "mysql://capabilities",
  "mysql://pool",
  "mysql://insights",
  "mysql://help",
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
 * Normalize an MCP resource URI so uppercase scheme/host variants (e.g. `MYSQL://AUDIT`)
 * match canonical checks while preserving table path case. Returns null on malformed URIs.
 */
function normalizeResourceUri(rawUri: string): string | null {
  const trimmed = rawUri.trim();
  if (trimmed === "") return null;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${scheme}//${host}${pathname}${parsed.search}`;
  } catch {
    return null;
  }
}

/**
 * Return true when granted scopes include db:* or table:*:* restrictions
 * without full/admin bypass privileges.
 */
export function hasResourceScopeRestrictions(grantedScopes: string[]): boolean {
  return getScopeProfile(grantedScopes).hasResourceRestrictions;
}

/**
 * Return true when granted scopes allow accessing the specified database/table
 * (always true when full/admin or no db/table restrictions are active).
 */
export function isTableAllowedByAuthScope(
  grantedScopes: string[],
  database: string,
  table: string,
): boolean {
  const profile = getScopeProfile(grantedScopes);
  if (profile.hasFull || profile.hasAdmin || !profile.hasResourceRestrictions) {
    return true;
  }
  if (database === "" || table === "") return false;
  return hasTableScope(grantedScopes, database, table);
}

/**
 * Authorize an MCP resource read or subscription URI against granted OAuth scopes.
 * Enforces `admin` on `mysql://audit`, `read` globally, table/DB checks on `mysql://table/*`,
 * DB-level checks on `SCHEMA_SCOPED_RESOURCE_URIS`, and fail-closed denial on other DB/server-wide `mysql://` resources under `db:*`/`table:*:*`.
 */
export function authorizeResourceScope(
  grantedScopes: string[],
  uri: string,
  defaultDatabase?: string,
): ScopeAuthorizationResult {
  const normalizedUri = normalizeResourceUri(uri);
  if (normalizedUri === null) {
    return {
      allowed: false,
      requiredScope: SCOPES.READ,
      reason: "Invalid resource URI",
    };
  }

  if (normalizedUri.split("?")[0] === "mysql://audit") {
    return hasScope(grantedScopes, SCOPES.ADMIN)
      ? { allowed: true, requiredScope: SCOPES.ADMIN }
      : {
          allowed: false,
          requiredScope: SCOPES.ADMIN,
          reason: "Audit resource requires admin scope",
        };
  }

  if (!hasScope(grantedScopes, SCOPES.READ)) {
    const reason = normalizedUri.startsWith("skill://")
      ? "Bundled skills require read scope"
      : "Reading MCP resources requires read scope";
    return { allowed: false, requiredScope: SCOPES.READ, reason };
  }

  if (normalizedUri.startsWith("mysql://help/")) {
    return { allowed: true, requiredScope: SCOPES.READ };
  }

  if (normalizedUri.startsWith("mysql://table/")) {
    let tableName = normalizedUri.slice("mysql://table/".length);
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

  if (SCHEMA_SCOPED_RESOURCE_URIS.has(normalizedUri)) {
    return authorizeToolCallScope(
      grantedScopes,
      "mysql_list_tables",
      {},
      defaultDatabase,
    );
  }

  if (normalizedUri.startsWith("mysql://") && !NON_DB_RESOURCE_URIS.has(normalizedUri)) {
    if (hasResourceScopeRestrictions(grantedScopes)) {
      return {
        allowed: false,
        requiredScope: SCOPES.READ,
        reason: `Database/table scope restrictions do not permit server-wide resource ${normalizedUri}`,
      };
    }
    return { allowed: true, requiredScope: SCOPES.READ };
  }

  return { allowed: true, requiredScope: SCOPES.READ };
}
