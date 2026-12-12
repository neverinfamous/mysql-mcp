/**
 * mysql-mcp - OAuth Scopes
 *
 * Scope definitions and utilities for MySQL MCP OAuth 2.1.
 */

import type { ToolGroup } from "../types/index.js";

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
 * Standard base scopes (dynamic pattern scopes are defined in SCOPE_PATTERNS)
 */
export const ALL_SCOPES = [
  SCOPES.READ,
  SCOPES.WRITE,
  SCOPES.ADMIN,
  SCOPES.FULL,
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
  mysql_vector_optimize: SCOPES.ADMIN,
};

/**
 * Parse scope string into array
 */
export function parseScopes(scopeString: string | undefined): string[] {
  if (!scopeString) return [];
  return scopeString.split(" ").filter((s) => s.length > 0);
}

export interface ScopeProfile {
  readonly scopes: readonly string[];
  readonly length: number;
  readonly scopeSet: ReadonlySet<string>;
  readonly hasFull: boolean;
  readonly hasAdmin: boolean;
  readonly hasWrite: boolean;
  readonly hasRead: boolean;
  readonly hasResourceRestrictions: boolean;
  readonly dbScopes: ReadonlySet<string>;
  readonly tableScopesByDb: ReadonlyMap<string, ReadonlySet<string>>;
}

const scopeProfileCache = new WeakMap<readonly string[], ScopeProfile>();

/**
 * Memoize an O(1) lookup profile for a granted scopes array.
 */
export function getScopeProfile(grantedScopes: readonly string[]): ScopeProfile {
  // [INVARIANT]: Verify cached.scopes element-wise to defend WeakMap cache against in-place caller mutation.
  const cached = scopeProfileCache.get(grantedScopes);
  if (
    cached?.scopes.length === grantedScopes.length &&
    cached.scopes.every((s, i) => s === grantedScopes[i])
  ) {
    return cached;
  }
  const scopeSet = new Set<string>(grantedScopes);
  const hasFull = scopeSet.has(SCOPES.FULL);
  const hasAdmin = scopeSet.has(SCOPES.ADMIN);
  const hasWrite = scopeSet.has(SCOPES.WRITE);
  const hasRead = scopeSet.has(SCOPES.READ);
  const dbScopes = new Set<string>();
  const tableScopesByDb = new Map<string, Set<string>>();

  for (const scope of grantedScopes) {
    if (SCOPE_PATTERNS.DATABASE.test(scope)) {
      dbScopes.add(scope.slice(3));
    } else if (SCOPE_PATTERNS.TABLE.test(scope)) {
      const rest = scope.slice(6);
      const colonIdx = rest.indexOf(":");
      if (colonIdx > 0 && colonIdx < rest.length - 1) {
        const db = rest.slice(0, colonIdx);
        const table = rest.slice(colonIdx + 1);
        let tables = tableScopesByDb.get(db);
        if (!tables) {
          tables = new Set<string>();
          tableScopesByDb.set(db, tables);
        }
        tables.add(table);
      }
    }
  }

  const profile: ScopeProfile = {
    scopes: grantedScopes.slice(),
    length: grantedScopes.length,
    scopeSet,
    hasFull,
    hasAdmin,
    hasWrite,
    hasRead,
    hasResourceRestrictions:
      !hasFull && !hasAdmin && (dbScopes.size > 0 || tableScopesByDb.size > 0),
    dbScopes,
    tableScopesByDb,
  };
  scopeProfileCache.set(grantedScopes, profile);
  return profile;
}

/**
 * Check if granted scopes include the required scope
 */
export function hasScope(
  grantedScopes: string[],
  requiredScope: string,
): boolean {
  const profile = getScopeProfile(grantedScopes);
  if (profile.hasFull) return true;
  if (profile.scopeSet.has(requiredScope)) return true;

  // Admin scope includes write and read
  if (requiredScope === SCOPES.READ || requiredScope === SCOPES.WRITE) {
    if (profile.hasAdmin) return true;
  }

  // Write scope includes read
  if (requiredScope === SCOPES.READ && profile.hasWrite) {
    return true;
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
  const profile = getScopeProfile(grantedScopes);
  if (profile.hasFull || profile.hasAdmin) {
    return true;
  }
  return profile.dbScopes.has(database);
}

/**
 * Check if table-specific scope matches
 */
export function hasTableScope(
  grantedScopes: string[],
  database: string,
  table: string,
): boolean {
  const profile = getScopeProfile(grantedScopes);
  if (profile.hasFull || profile.hasAdmin) {
    return true;
  }
  if (profile.dbScopes.has(database)) {
    return true;
  }
  return profile.tableScopesByDb.get(database)?.has(table) ?? false;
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

const PLACEHOLDER_AUTH_TOKENS = new Set([
  "changeme",
  "replace-me",
  "replace_me",
  "your-token-here",
  "your_token_here",
  "your-secret-here",
  "your_secret_here",
  "<token>",
  "<auth-token>",
]);

/** Returns true if a bearer token matches a known template placeholder. */
export function isPlaceholderAuthToken(trimmedToken: string): boolean {
  return PLACEHOLDER_AUTH_TOKENS.has(trimmedToken.toLowerCase());
}
