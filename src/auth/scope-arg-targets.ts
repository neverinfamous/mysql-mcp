/**
 * mysql-mcp - Tool Argument Target Extraction Helpers
 *
 * Extracts database, table, and SQL statement targets from arbitrary tool arguments
 * for `db:*` / `table:*:*` OAuth scope enforcement.
 */

import { isRecord } from "../utils/type-guards.js";
import {
  type ResourceTarget,
  type SqlToken,
  tokenizeSql,
  unquoteIdent,
  parseQualifiedName,
  extractSqlTargets,
} from "./sql-target-extractor.js";

const NESTED_TABLE_KEYS = [
  "name",
  "table",
  "tableName",
  "tbl",
  "table_name",
  "tables",
  "collection",
  "collectionName",
  "coll",
  "view",
  "viewName",
] as const;
const NESTED_SQL_KEYS = ["sql", "query", "statement", "statements", "queries", "sqls", "ddlQuery", "body", "definition"] as const;
const TRIGGER_NAME_NESTED_KEYS = ["name", "triggerName", ...NESTED_TABLE_KEYS] as const;
const EXTRA_DB_KEYS = ["schemas", "includeSchemas", "includeSchema"] as const;
const SENSITIVE_DB_ALIASES = ["table", "tableName"] as const;
const BASE_SQL_ARG_KEYS = ["query", "sql", "statement", "statements", "queries", "sqls", "ddlQuery"] as const;
const WHERE_SQL_ARG_KEYS = ["where", "filter", "condition"] as const;
const EXCLUDE_WHERE_SCAN_TOOLS = new Set([
  "mysql_migration_record",
  "mysql_list_schemas",
  "mysql_list_tables",
]);
const VIEW_SQL_ARG_KEYS = [...BASE_SQL_ARG_KEYS, "definition"] as const;
const TRIGGER_SQL_ARG_KEYS = [...BASE_SQL_ARG_KEYS, "definition", "body"] as const;
const SPATIAL_SWAP_TOOLS = new Set(["mysql_spatial_contains", "mysql_spatial_within"]);
const SPATIAL_SWAP_KEYS = ["spatialColumn", "geometryColumn", "column", "columnName", "geomColumn", "col", "columns"] as const;
const SPATIAL_SWAP_NESTED_KEYS = [
  ...NESTED_TABLE_KEYS,
  "column",
  "columnName",
  "geomColumn",
  "geometryColumn",
  "spatialColumn",
] as const;
const WKT_PREFIX_RE =
  /^\s*(?:SRID\s*=\s*\d+\s*;\s*)?(?:MULTI)?(?:POINT|LINESTRING|POLYGON|GEOMETRYCOLLECTION|GEOMETRY)\b/i;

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
  "collectionName",
  "coll",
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
  "mysql_audit_diff_backup",
  "mysql_audit_restore_backup",
]);

const PURE_SQL_TOOLS = new Set([
  "mysql_read_query",
  "mysql_write_query",
  "mysql_transaction_execute",
  "mysql_transaction_begin",
  "mysql_transaction_commit",
  "mysql_transaction_rollback",
]);

const MAX_JSON_UNWRAP_CHARS = 1_048_576;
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

function extractNestedStrings(
  val: unknown,
  nestedKeys: readonly string[],
  allowNumbers: boolean,
  depth = 0,
): string[] {
  if (depth > 4) return [];
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return [];
    const unwrapped = tryUnwrapJsonString(trimmed, depth);
    if (unwrapped !== trimmed) {
      return extractNestedStrings(unwrapped, nestedKeys, allowNumbers, depth + 1);
    }
    return [trimmed];
  }
  if (allowNumbers && typeof val === "number" && Number.isFinite(val)) {
    return [String(val)];
  }
  if (Array.isArray(val)) {
    return val.flatMap((item) => extractNestedStrings(item, nestedKeys, allowNumbers, depth + 1));
  }
  if (isRecord(val)) {
    const out: string[] = [];
    for (const nested of nestedKeys) {
      if (val[nested] !== undefined) {
        out.push(...extractNestedStrings(val[nested], nestedKeys, allowNumbers, depth + 1));
      }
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
    if (args[key] !== undefined) {
      extractNestedStrings(args[key], DB_ARG_KEYS, true).forEach(addDb);
    }
  }
  if (toolName === "mysql_security_sensitive_tables") {
    for (const dbAlias of SENSITIVE_DB_ALIASES) {
      if (args[dbAlias] !== undefined) {
        extractNestedStrings(args[dbAlias], NESTED_TABLE_KEYS, false).forEach(addDb);
      }
    }
  } else if (toolName === "mysql_create_schema" || toolName === "mysql_drop_schema") {
    if (args["name"] !== undefined) {
      extractNestedStrings(args["name"], NESTED_TABLE_KEYS, false).forEach(addDb);
    }
  }
  for (const extraDbKey of EXTRA_DB_KEYS) {
    if (args[extraDbKey] !== undefined) {
      extractNestedStrings(args[extraDbKey], NESTED_TABLE_KEYS, false).forEach(addDb);
    }
  }
  return explicitDbs;
}

const isCsvIdentToken = (tok: SqlToken | undefined): tok is SqlToken =>
  tok !== undefined && (tok.kind === "word" || tok.kind === "quotedId" || tok.kind === "dquote");

function parseTableArgSegments(raw: string): ResourceTarget[] {
  if (raw.includes(",")) {
    const tokens = tokenizeSql(raw);
    if (tokens.some((t) => t.kind === "comma")) {
      const results: ResourceTarget[] = [];
      let segStart = 0;
      for (let i = 0; i <= tokens.length; i++) {
        if (i < tokens.length && tokens[i]?.kind !== "comma") continue;
        const segLen = i - segStart;
        const first = tokens[segStart];
        const dot = tokens[segStart + 1];
        const second = tokens[segStart + 2];
        if (segLen === 3 && isCsvIdentToken(first) && dot?.kind === "dot" && isCsvIdentToken(second)) {
          results.push({ database: first.value, table: second.value });
        } else if (segLen === 1 && isCsvIdentToken(first)) {
          results.push({ table: first.value });
        }
        segStart = i + 1;
      }
      if (results.length > 0) return results;
    }
  }
  const parsed = parseQualifiedName(raw);
  if (parsed === null) return [];
  return [
    parsed.database !== undefined
      ? { database: parsed.database, table: parsed.table }
      : { table: parsed.table },
  ];
}

function collectArgTableTargets(args: Record<string, unknown>, toolName?: string): ResourceTarget[] {
  const targets: ResourceTarget[] = [];
  if (toolName !== undefined && PURE_SQL_TOOLS.has(toolName)) {
    return targets;
  }
  const pushTableTarget = (raw: string): void => {
    targets.push(...parseTableArgSegments(raw));
  };
  for (const key of TABLE_ARG_KEYS) {
    if (toolName === "mysql_security_sensitive_tables" && (key === "table" || key === "tableName")) {
      continue;
    }
    if (args[key] !== undefined) {
      extractNestedStrings(args[key], NESTED_TABLE_KEYS, false).forEach(pushTableTarget);
    }
  }
  if (toolName === "mysql_migration_record") {
    targets.push({ table: "_mcp_schema_versions" });
    return targets;
  }
  if (toolName === "mysql_audit_list_backups" && args["target"] !== undefined) {
    extractNestedStrings(args["target"], NESTED_TABLE_KEYS, false).forEach(pushTableTarget);
  }
  if (toolName === "mysql_create_trigger" || toolName === "mysql_drop_trigger") {
    for (const k of ["name", "triggerName", "otherTrigger"] as const) {
      if (args[k] === undefined) continue;
      for (const tName of extractNestedStrings(args[k], TRIGGER_NAME_NESTED_KEYS, false)) {
        const parsed = parseQualifiedName(tName);
        if (parsed?.database !== undefined) targets.push({ database: parsed.database });
      }
    }
  } else if (toolName !== undefined && !NON_TABLE_NAME_TOOLS.has(toolName)) {
    if (args["name"] !== undefined) {
      extractNestedStrings(args["name"], NESTED_TABLE_KEYS, false).forEach(pushTableTarget);
    }
  } else if (toolName === undefined && targets.length === 0 && args["name"] !== undefined) {
    extractNestedStrings(args["name"], NESTED_TABLE_KEYS, false).forEach(pushTableTarget);
  }
  // [INVARIANT]: Spatial contains/within tools accept swapped (WKT, table) args; scan column keys as table targets when table slot holds WKT.
  if (toolName !== undefined && SPATIAL_SWAP_TOOLS.has(toolName)) {
    const tableSlotValues: string[] = [];
    for (const k of ["table", "tableName", "name", "tbl", "table_name"] as const) {
      if (args[k] !== undefined) {
        tableSlotValues.push(...extractNestedStrings(args[k], NESTED_TABLE_KEYS, false));
      }
    }
    if (tableSlotValues.some((v) => WKT_PREFIX_RE.test(v))) {
      for (const colKey of SPATIAL_SWAP_KEYS) {
        if (args[colKey] !== undefined) {
          extractNestedStrings(args[colKey], SPATIAL_SWAP_NESTED_KEYS, false).forEach(pushTableTarget);
        }
      }
    }
  }
  return targets;
}

/** Extract all database, table, and dynamic/global SQL indicators from tool arguments. */
export function extractArgTargets(
  args: Record<string, unknown>,
  toolName?: string,
): {
  targets: ResourceTarget[];
  explicitDb: string | undefined;
  hasDynamicOrGlobal: boolean;
} {
  const explicitDbs = collectExplicitDatabases(args, toolName);
  const targets = collectArgTableTargets(args, toolName);
  const baseSqlKeys =
    toolName === "mysql_migration_record"
      ? ([] as const)
      : toolName === "mysql_create_trigger"
        ? TRIGGER_SQL_ARG_KEYS
        : toolName === "mysql_create_view"
          ? VIEW_SQL_ARG_KEYS
          : BASE_SQL_ARG_KEYS;
  const includeWhereScan =
    toolName === undefined ||
    (!EXCLUDE_WHERE_SCAN_TOOLS.has(toolName) && !toolName.startsWith("mysql_doc_"));
  const sqlKeys = includeWhereScan ? [...baseSqlKeys, ...WHERE_SQL_ARG_KEYS] : baseSqlKeys;

  for (const sqlKey of sqlKeys) {
    if (args[sqlKey] === undefined) continue;
    for (const sqlVal of extractNestedStrings(args[sqlKey], NESTED_SQL_KEYS, false)) {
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
