import { z } from "zod";
import { toRecord } from "../../../../utils/type-guards.js";

export function stripUnknownKeys(
  target: Record<string, unknown>,
  keys: readonly string[],
): void {
  for (const key of keys) {
    Reflect.deleteProperty(target, key);
  }
}

const BASE_NOISE_KEYS = [
  "limit", "count", "max", "top", "rows", "size", "take",
  "sort", "orderBy", "order_by",
  "summary", "database", "schema", "table", "status", "stats",
  "variables", "metrics", "filter", "pattern", "search", "like",
  "name", "variable", "category", "type", "group",
  "query", "sql", "statement", "command",
  "user", "username", "hostgroup", "hostgroup_id",
  "server", "host", "port", "id", "rule_id", "match_digest", "digest",
  "SessionID", "cli_host", "cli_port", "srv_host", "srv_port", "time_ms", "info",
] as const;

export const ProxySQLBaseInputSchemaBase = z.object({}).loose();

export const ProxySQLBaseInputSchema = z.preprocess((val: unknown) => {
  if (typeof val !== "object" || val === null) return val ?? {};
  const result = { ...toRecord(val) };
  stripUnknownKeys(result, BASE_NOISE_KEYS);
  return result;
}, z.object({}).strict());

export const ProxySQLUsersInputSchemaBase = z
  .object({
    username: z
      .unknown()
      .optional()
      .describe(
        "Filter by username. Anti-Hallucination Hint: use 'username', not 'user'.",
      ),
    user: z.unknown().optional().describe("Alias for username"),
    name: z.unknown().optional().describe("Alias for username"),
    id: z.unknown().optional().describe("Alias for username"),
  })
  .loose();

const USERS_NOISE_KEYS = [
  "user", "name", "id",
  "limit", "count", "max", "top", "rows", "size", "take",
  "database", "schema", "table", "status", "stats", "summary",
  "variables", "metrics", "category", "type", "filter", "group",
  "active", "role", "privileges", "server", "hostname",
] as const;

export const ProxySQLUsersInputSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "string") return { username: val };
    if (typeof val === "number") return { username: String(val) };
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };

    if (result["username"] === undefined) {
      result["username"] = result["user"] ?? result["name"] ?? result["id"];
    }
    stripUnknownKeys(result, USERS_NOISE_KEYS);

    const username = result["username"];
    if (
      username !== undefined &&
      (typeof username === "number" || typeof username === "boolean")
    ) {
      result["username"] = String(username);
    }
    return result;
  },
  z
    .object({
      username: z
        .string()
        .max(256, "username cannot exceed 256 characters")
        .optional()
        .describe(
          "Filter by username. Anti-Hallucination Hint: use 'username', not 'user'.",
        ),
    })
    .strict(),
);

export const ProxySQLStatusInputSchemaBase = z
  .object({
    summary: z
      .unknown()
      .optional()
      .describe(
        "If true (default), returns only key metrics (version, uptime, queries, connections) instead of all status variables. Anti-Hallucination Hint: pass 'summary', not 'database' or 'table'.",
      ),
    database: z.unknown().optional().describe("Alias for summary"),
    table: z.unknown().optional().describe("Alias for summary"),
    category: z.unknown().optional().describe("Ignored alias"),
    type: z.unknown().optional().describe("Ignored alias"),
    filter: z.unknown().optional().describe("Ignored alias"),
  })
  .loose();

const STATUS_ALIAS_KEYS = [
  "database", "table", "status", "stats", "variables", "metrics",
] as const;

const STATUS_NOISE_KEYS = [
  ...STATUS_ALIAS_KEYS,
  "schema", "category", "type", "filter", "group",
  "hostgroup", "hostgroup_id", "info", "name", "variable",
  "limit", "count", "max", "top", "rows", "size", "take",
] as const;

export const ProxySQLStatusInputSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "boolean") return { summary: val };
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };

    for (const key of STATUS_ALIAS_KEYS) {
      const candidate = result[key];
      if (
        result["summary"] === undefined &&
        (typeof candidate === "boolean" || typeof candidate === "string")
      ) {
        result["summary"] = candidate;
      }
    }
    stripUnknownKeys(result, STATUS_NOISE_KEYS);

    if (typeof result["summary"] === "number") {
      result["summary"] = result["summary"] !== 0;
    } else if (typeof result["summary"] === "string") {
      const s = result["summary"].toLowerCase();
      if (["true", "yes", "1", "t", "y"].includes(s)) result["summary"] = true;
      else if (["false", "no", "0", "f", "n"].includes(s)) {
        result["summary"] = false;
      }
    }
    return result;
  },
  z
    .object({
      summary: z
        .boolean()
        .default(true)
        .describe(
          "If true (default), returns only key metrics (version, uptime, queries, connections) instead of all status variables. Anti-Hallucination Hint: pass 'summary', not 'database' or 'table'.",
        ),
    })
    .strict(),
);
