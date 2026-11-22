/**
 * Annotation audit rules and allowlists for `scripts/test-tool-annotations.mjs`.
 */

export const EXPECTED_TOOL_COUNT = 242;

export const SDK_REGISTERED_TOOLS = new Set(["mysql_server_config"]);

export const OPEN_WORLD_ALLOWLIST = new Set([
  "mysql_execute_code",
  "mysql_router_status",
  "mysql_router_routes",
  "mysql_router_route_status",
  "mysql_router_route_health",
  "mysql_router_route_connections",
  "mysql_router_route_destinations",
  "mysql_router_route_blocked_hosts",
  "mysql_router_metadata_status",
  "mysql_router_pool_status",
  "proxysql_status",
  "proxysql_servers",
  "proxysql_query_rules",
  "proxysql_query_digest",
  "proxysql_connection_pool",
  "proxysql_users",
  "proxysql_global_variables",
  "proxysql_runtime_status",
  "proxysql_memory_stats",
  "proxysql_commands",
  "proxysql_process_list",
  "mysqlsh_version",
  "mysqlsh_check_upgrade",
  "mysqlsh_export_table",
  "mysqlsh_import_table",
  "mysqlsh_import_json",
  "mysqlsh_dump_instance",
  "mysqlsh_dump_schemas",
  "mysqlsh_dump_tables",
  "mysqlsh_load_dump",
  "mysqlsh_run_script",
]);

export function createAnnotationStats() {
  return {
    hasAnnotations: 0,
    hasOpenWorldHint: 0,
    hasReadOnlyHint: 0,
    hasDestructiveHint: 0,
    hasSensitiveHint: 0,
    hasIdempotentHint: 0,
    hasTitle: 0,
    openWorldTrue: [],
    openWorldFalse: 0,
    readOnlyTrue: [],
    destructiveTrue: [],
    sensitiveTrue: [],
    contradictions: [],
    missingAnnotations: [],
    missingOpenWorld: [],
    missingReadOnly: [],
    missingDestructive: [],
    missingSensitive: [],
    missingTitle: [],
    readOnlyMissingIdempotent: [],
  };
}

export function collectToolAnnotationStat(stats, tool) {
  const a = tool.annotations;
  if (!a) {
    stats.missingAnnotations.push(tool.name);
    return;
  }
  stats.hasAnnotations++;

  if (typeof a.openWorldHint === "boolean") {
    stats.hasOpenWorldHint++;
    if (a.openWorldHint) stats.openWorldTrue.push(tool.name);
    else stats.openWorldFalse++;
  } else {
    stats.missingOpenWorld.push(tool.name);
  }

  if (typeof a.readOnlyHint === "boolean") {
    stats.hasReadOnlyHint++;
    if (a.readOnlyHint) stats.readOnlyTrue.push(tool.name);
  } else {
    stats.missingReadOnly.push(tool.name);
  }

  if (typeof a.destructiveHint === "boolean") {
    stats.hasDestructiveHint++;
    if (a.destructiveHint) stats.destructiveTrue.push(tool.name);
  } else {
    stats.missingDestructive.push(tool.name);
  }

  if (typeof a.sensitiveHint === "boolean") {
    stats.hasSensitiveHint++;
    if (a.sensitiveHint) stats.sensitiveTrue.push(tool.name);
  } else {
    stats.missingSensitive.push(tool.name);
  }

  if (typeof a.idempotentHint === "boolean") stats.hasIdempotentHint++;

  const hasTitle =
    (typeof tool.title === "string" && tool.title.length > 0) ||
    (typeof a.title === "string" && a.title.length > 0);
  if (hasTitle) stats.hasTitle++;
  else stats.missingTitle.push(tool.name);

  if (a.readOnlyHint === true && a.destructiveHint === true) {
    stats.contradictions.push(tool.name);
  }
  if (a.readOnlyHint === true && a.idempotentHint !== true) {
    stats.readOnlyMissingIdempotent.push(tool.name);
  }
}

export function pct(count, total) {
  const p = total > 0 ? ((count / total) * 100).toFixed(1) : "0.0";
  return `${count}/${total} (${p}%)`;
}
