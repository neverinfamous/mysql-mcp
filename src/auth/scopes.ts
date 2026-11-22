/**
 * mysql-mcp - OAuth Scopes
 *
 * Scope definitions and utilities for MySQL MCP OAuth 2.1.
 */

import type { ToolGroup } from "../types/index.js";

// =============================================================================
// Scope Definitions
// =============================================================================

/**
 * Standard OAuth scopes for mysql-mcp
 */
export const SCOPES = {
  /** Read-only access to all databases */
  READ: "read",

  /** Read and write access to all databases */
  WRITE: "write",

  /** Administrative access (OPTIMIZE, ANALYZE, etc.) */
  ADMIN: "admin",

  /** Full access to all operations */
  FULL: "full",
} as const;

export type StandardScope = (typeof SCOPES)[keyof typeof SCOPES];

/**
 * All supported scopes including patterns
 */
export const ALL_SCOPES = [
  SCOPES.READ,
  SCOPES.WRITE,
  SCOPES.ADMIN,
  SCOPES.FULL,
  // Pattern scopes: db:{name}, table:{db}:{table}
] as const;

/**
 * Base standard scopes (without dynamic patterns)
 */
export const BASE_SCOPES = [
  SCOPES.READ,
  SCOPES.WRITE,
  SCOPES.ADMIN,
  SCOPES.FULL,
] as const;

/**
 * Regex patterns for dynamic scopes
 */
export const SCOPE_PATTERNS = {
  /** Matches db:{name} */
  DATABASE: /^db:.+$/,
  /** Matches table:{db}:{table} */
  TABLE: /^table:.+:.+$/,
} as const;

// =============================================================================
// Tool Group to Scope Mapping
// =============================================================================

/**
 * Map tool groups to required minimum scopes
 */
export const TOOL_GROUP_SCOPES: Record<ToolGroup, StandardScope> = {
  core: SCOPES.WRITE,
  json: SCOPES.READ,
  text: SCOPES.READ,
  fulltext: SCOPES.READ,
  performance: SCOPES.READ,
  optimization: SCOPES.READ,
  monitoring: SCOPES.READ,
  admin: SCOPES.ADMIN,
  backup: SCOPES.ADMIN,
  replication: SCOPES.ADMIN,
  partitioning: SCOPES.ADMIN,
  transactions: SCOPES.WRITE,
  router: SCOPES.READ,
  proxysql: SCOPES.READ,
  shell: SCOPES.ADMIN,
  // New tool groups (v2.0.0)
  schema: SCOPES.READ,
  events: SCOPES.ADMIN,
  sysschema: SCOPES.READ,
  stats: SCOPES.READ,
  spatial: SCOPES.READ,
  security: SCOPES.ADMIN,
  cluster: SCOPES.READ,
  roles: SCOPES.ADMIN,
  docstore: SCOPES.WRITE,
  codemode: SCOPES.ADMIN,
  introspection: SCOPES.READ,
  migration: SCOPES.WRITE,
  vector: SCOPES.WRITE,
};

/**
 * Per-tool scope overrides.
 * Some tools in a group may require different scopes than the group default.
 */
export const TOOL_SCOPE_OVERRIDES: Record<string, StandardScope> = {
  // Core group (default: write)
  mysql_read_query: SCOPES.READ,
  mysql_list_tables: SCOPES.READ,
  mysql_describe_table: SCOPES.READ,
  mysql_get_indexes: SCOPES.READ,
  mysql_check_version: SCOPES.READ,
  mysql_drop_table: SCOPES.ADMIN,
  mysql_enable_versioning: SCOPES.ADMIN,
  mysql_disable_versioning: SCOPES.ADMIN,

  // Admin group (default: admin)
  mysql_check_table: SCOPES.READ,
  mysql_append_insight: SCOPES.WRITE,

  // Backup group (default: admin)
  mysql_audit_list_backups: SCOPES.READ,
  mysql_audit_diff_backup: SCOPES.READ,
  mysql_export_table: SCOPES.READ,
  mysql_import_data: SCOPES.WRITE,

  // Replication group (default: admin; status tools are read-only)
  mysql_master_status: SCOPES.READ,
  mysql_slave_status: SCOPES.READ,
  mysql_binlog_events: SCOPES.READ,
  mysql_gtid_status: SCOPES.READ,
  mysql_replication_lag: SCOPES.READ,

  // Partitioning group (default: admin)
  mysql_partition_info: SCOPES.READ,

  // Shell group (default: admin)
  mysqlsh_version: SCOPES.READ,
  mysqlsh_check_upgrade: SCOPES.READ,
  mysqlsh_import_table: SCOPES.WRITE,
  mysqlsh_import_json: SCOPES.WRITE,

  // Events group (default: admin)
  mysql_event_list: SCOPES.READ,
  mysql_event_status: SCOPES.READ,
  mysql_scheduler_status: SCOPES.READ,

  // Roles group (default: admin)
  mysql_role_list: SCOPES.READ,
  mysql_role_grants: SCOPES.READ,
  mysql_user_roles: SCOPES.READ,

  // Security group (default: admin)
  mysql_security_firewall_status: SCOPES.READ,
  mysql_security_mask_data: SCOPES.READ,
  mysql_security_sensitive_tables: SCOPES.READ,
  mysql_security_ssl_status: SCOPES.READ,
  mysql_security_password_validate: SCOPES.READ,

  // ProxySQL group (default: read)
  proxysql_commands: SCOPES.ADMIN,

  // JSON group (default: read)
  mysql_json_set: SCOPES.WRITE,
  mysql_json_insert: SCOPES.WRITE,
  mysql_json_replace: SCOPES.WRITE,
  mysql_json_remove: SCOPES.WRITE,
  mysql_json_array_append: SCOPES.WRITE,
  mysql_json_update: SCOPES.WRITE,

  // Fulltext group (default: read)
  mysql_fulltext_create: SCOPES.WRITE,
  mysql_fulltext_drop: SCOPES.WRITE,

  // Spatial group (default: read)
  mysql_spatial_create_column: SCOPES.WRITE,
  mysql_spatial_create_index: SCOPES.WRITE,

  // Stats group (default: read)
  mysql_stats_histogram: SCOPES.ADMIN,

  // Schema group (default: read)
  mysql_create_schema: SCOPES.ADMIN,
  mysql_drop_schema: SCOPES.ADMIN,
  mysql_create_trigger: SCOPES.WRITE,
  mysql_drop_trigger: SCOPES.WRITE,
  mysql_create_view: SCOPES.WRITE,
  mysql_drop_view: SCOPES.WRITE,

  // Docstore group (default: write)
  mysql_doc_list_collections: SCOPES.READ,
  mysql_doc_collection_info: SCOPES.READ,
  mysql_doc_find: SCOPES.READ,
  mysql_doc_drop_collection: SCOPES.ADMIN,

  // Migration group (default: write)
  mysql_migration_history: SCOPES.READ,
  mysql_migration_status: SCOPES.READ,
  mysql_migration_apply: SCOPES.ADMIN,
  mysql_migration_rollback: SCOPES.ADMIN,

  // Vector group (default: write)
  mysql_vector_info: SCOPES.READ,
  mysql_vector_stats: SCOPES.READ,
  mysql_vector_search: SCOPES.READ,
  mysql_vector_range_search: SCOPES.READ,
  mysql_vector_hybrid_search: SCOPES.READ,
  mysql_vector_get: SCOPES.READ,
};

// =============================================================================
// Scope Utilities
// =============================================================================

/**
 * Parse scope string into array
 */
export function parseScopes(scopeString: string | undefined): string[] {
  if (!scopeString) return [];
  return scopeString.split(" ").filter((s) => s.length > 0);
}

/**
 * Check if granted scopes include the required scope
 */
export function hasScope(
  grantedScopes: string[],
  requiredScope: string,
): boolean {
  // Full scope grants everything
  if (grantedScopes.includes(SCOPES.FULL)) {
    return true;
  }

  // Direct match
  if (grantedScopes.includes(requiredScope)) {
    return true;
  }

  // Admin scope includes write and read
  if (requiredScope === SCOPES.READ || requiredScope === SCOPES.WRITE) {
    if (grantedScopes.includes(SCOPES.ADMIN)) {
      return true;
    }
  }

  // Write scope includes read
  if (requiredScope === SCOPES.READ) {
    if (grantedScopes.includes(SCOPES.WRITE)) {
      return true;
    }
  }

  return false;
}

/**
 * Check if granted scopes include any of the required scopes
 */
export function hasAnyScope(
  grantedScopes: string[],
  requiredScopes: string[],
): boolean {
  return requiredScopes.some((scope) => hasScope(grantedScopes, scope));
}

/**
 * Check if granted scopes include all of the required scopes
 */
export function hasAllScopes(
  grantedScopes: string[],
  requiredScopes: string[],
): boolean {
  return requiredScopes.every((scope) => hasScope(grantedScopes, scope));
}

/**
 * Get the required scope for a tool group
 */
export function getScopeForToolGroup(group: ToolGroup): StandardScope {
  return TOOL_GROUP_SCOPES[group] ?? SCOPES.READ;
}

/**
 * Check if database-specific scope matches
 */
export function hasDatabaseScope(
  grantedScopes: string[],
  database: string,
): boolean {
  // Full or admin grants all databases
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return true;
  }

  // Check for db:{name} pattern
  const dbScope = `db:${database}`;
  return grantedScopes.includes(dbScope);
}

/**
 * Check if table-specific scope matches
 */
export function hasTableScope(
  grantedScopes: string[],
  database: string,
  table: string,
): boolean {
  // Full or admin grants all tables
  if (
    grantedScopes.includes(SCOPES.FULL) ||
    grantedScopes.includes(SCOPES.ADMIN)
  ) {
    return true;
  }

  // Check for db:{name} scope (grants access to all tables in db)
  if (hasDatabaseScope(grantedScopes, database)) {
    return true;
  }

  // Check for table:{db}:{table} pattern
  const tableScope = `table:${database}:${table}`;
  return grantedScopes.includes(tableScope);
}

/**
 * Get scope display name
 */
export function getScopeDisplayName(scope: string): string {
  switch (scope) {
    case SCOPES.READ:
      return "Read Only";
    case SCOPES.WRITE:
      return "Read/Write";
    case SCOPES.ADMIN:
      return "Administrative";
    case SCOPES.FULL:
      return "Full Access";
    default:
      if (scope.startsWith("db:")) {
        return `Database: ${scope.slice(3)}`;
      }
      if (scope.startsWith("table:")) {
        return `Table: ${scope.slice(6)}`;
      }
      return scope;
  }
}
