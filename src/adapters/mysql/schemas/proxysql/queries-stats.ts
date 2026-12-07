import { z } from "zod";
import { stripUnknownKeys } from "./servers-rules.js";
import { toRecord } from "../../../../utils/type-guards.js";
import { coerceStrictInt } from "../../../../utils/validators.js";

export const ProxySQLLimitInputSchemaBase = z
  .object({
    limit: z
      .unknown()
      .optional()
      .describe(
        "Maximum number of results to return (default: 20). Anti-Hallucination Hint: use 'limit', not 'count'.",
      ),
    count: z.unknown().optional().describe("Alias for limit"),
    max: z.unknown().optional().describe("Alias for limit"),
    top: z.unknown().optional().describe("Alias for limit"),
    rows: z.unknown().optional().describe("Alias for limit"),
    size: z.unknown().optional().describe("Alias for limit"),
    take: z.unknown().optional().describe("Alias for limit"),
  })
  .loose();

const LIMIT_ALIASES = ["count", "max", "top", "rows", "size", "take"] as const;

const LIMIT_NOISE_KEYS = [
  ...LIMIT_ALIASES,
  "database", "schema", "db", "table", "status", "state", "stats",
  "summary", "variables", "metrics", "category", "type", "filter",
  "group", "query", "sql", "statement", "user", "username", "host",
  "port", "id", "session", "session_id", "client", "client_host",
  "server", "server_host", "time", "command", "hostgroup", "hostgroup_id",
  "destination_hostgroup", "rule_id", "active", "match_digest", "digest",
  "client_ip", "client_port", "server_ip", "server_port", "ip", "ip_address",
  "process_id", "pid", "thread_id", "connection_id", "client_addr",
  "proxy_addr", "SessionID", "cli_host", "cli_port", "srv_host", "srv_port",
  "time_ms", "info",
] as const;

export const ProxySQLLimitInputSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "number") return { limit: val };
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };

    if (result["limit"] === undefined) {
      for (const alias of LIMIT_ALIASES) {
        if (result[alias] !== undefined) {
          result["limit"] = result[alias];
          break;
        }
      }
    }
    stripUnknownKeys(result, LIMIT_NOISE_KEYS);

    const limit = result["limit"];
    if (typeof limit === "string") {
      if (limit.trim() === "") {
        delete result["limit"];
      } else {
        result["limit"] = coerceStrictInt(limit);
      }
    }
    return result;
  },
  z
    .object({
      limit: z
        .number()
        .int("limit must be an integer")
        .min(0)
        .max(100)
        .optional()
        .describe(
          "Maximum number of results to return (default: 20, max: 100). Anti-Hallucination Hint: use 'limit', not 'count'.",
        ),
    })
    .strict(),
);

export const ProxySQLHostgroupInputSchemaBase = z
  .object({
    hostgroup_id: z
      .unknown()
      .optional()
      .describe(
        "Filter by hostgroup ID. Anti-Hallucination Hint: use 'hostgroup_id', not 'hostgroup'.",
      ),
    hostgroup: z.unknown().optional().describe("Alias for hostgroup ID"),
    id: z.unknown().optional().describe("Alias for hostgroup ID"),
  })
  .loose();

const HOSTGROUP_NOISE_KEYS = [
  "hostgroup", "id",
  "limit", "count", "max", "top", "rows", "size", "take",
  "database", "schema", "table", "status", "stats", "summary",
  "variables", "metrics", "category", "type", "filter", "group",
  "server", "hostname", "port", "host", "name",
] as const;

export const ProxySQLHostgroupInputSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "number") return { hostgroup_id: val };
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };
    if (result["hostgroup_id"] === undefined) {
      result["hostgroup_id"] = result["hostgroup"] ?? result["id"];
    }
    stripUnknownKeys(result, HOSTGROUP_NOISE_KEYS);

    const hostgroupId = result["hostgroup_id"];
    if (typeof hostgroupId === "string" && hostgroupId.trim() !== "") {
      result["hostgroup_id"] = coerceStrictInt(hostgroupId);
    }
    return result;
  },
  z
    .object({
      hostgroup_id: z
        .number()
        .int()
        .nonnegative()
        .max(2147483647, "hostgroup_id exceeds 32-bit integer limit")
        .optional()
        .describe(
          "Filter by hostgroup ID. Anti-Hallucination Hint: use 'hostgroup_id', not 'hostgroup'.",
        ),
    })
    .strict(),
);

export const ProxySQLVariableFilterSchemaBase = z
  .object({
    prefix: z
      .unknown()
      .optional()
      .describe("Variable prefix filter: mysql, admin, or all (default: all)"),
    like: z
      .unknown()
      .optional()
      .describe(
        "LIKE pattern to filter variable names (e.g., '%connection%'). Applied after prefix filter.",
      ),
    limit: z
      .unknown()
      .optional()
      .describe("Maximum number of variables to return (default: 10)"),
    count: z.unknown().optional().describe("Alias for limit"),
    max: z.unknown().optional().describe("Alias for limit"),
    top: z.unknown().optional().describe("Alias for limit"),
    rows: z.unknown().optional().describe("Alias for limit"),
    size: z.unknown().optional().describe("Alias for limit"),
    take: z.unknown().optional().describe("Alias for limit"),
    pattern: z.unknown().optional().describe("Alias for like"),
    search: z.unknown().optional().describe("Alias for like"),
    name: z.unknown().optional().describe("Alias for like"),
    variable_name: z.unknown().optional().describe("Alias for like"),
    variable: z.unknown().optional().describe("Alias for like"),
  })
  .loose();

const LIKE_ALIASES = [
  "pattern", "search", "name", "variable_name", "variable",
] as const;

const VAR_FILTER_NOISE_KEYS = [
  ...LIKE_ALIASES,
  ...LIMIT_ALIASES,
  "database", "schema", "table", "status", "stats", "summary",
  "metrics", "category", "type", "filter", "group", "variables", "info",
] as const;

export const ProxySQLVariableFilterSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };

    if (result["like"] === undefined) {
      for (const alias of LIKE_ALIASES) {
        if (result[alias] !== undefined) {
          result["like"] = result[alias];
          break;
        }
      }
    }
    if (result["limit"] === undefined) {
      for (const alias of LIMIT_ALIASES) {
        if (result[alias] !== undefined) {
          result["limit"] = result[alias];
          break;
        }
      }
    }
    stripUnknownKeys(result, VAR_FILTER_NOISE_KEYS);

    if (
      result["like"] !== undefined &&
      (typeof result["like"] === "number" || typeof result["like"] === "boolean")
    ) {
      result["like"] = String(result["like"]);
    }
    if (typeof result["prefix"] === "string") {
      const p = result["prefix"].toLowerCase();
      if (p === "mysql" || p === "admin" || p === "all") {
        result["prefix"] = p;
      }
    }
    const limit = result["limit"];
    if (typeof limit === "string" && limit.trim() !== "") {
      result["limit"] = coerceStrictInt(limit);
    }
    return result;
  },
  z
    .object({
      prefix: z
        .enum(["mysql", "admin", "all"])
        .optional()
        .describe("Variable prefix filter: mysql, admin, or all (default: all)"),
      like: z
        .string()
        .max(256, "like pattern cannot exceed 256 characters")
        .regex(
          /^[a-zA-Z0-9_%\-. *]+$/,
          "Invalid like pattern — only alphanumeric, underscore, dash, dot, percent (%), and space characters are allowed",
        )
        .optional()
        .describe(
          "LIKE pattern to filter variable names (e.g., '%connection%'). Applied after prefix filter.",
        ),
      limit: z
        .number()
        .int("limit must be an integer")
        .min(0)
        .max(100)
        .optional()
        .describe("Maximum number of variables to return (default: 10, max: 100)"),
    })
    .strict(),
);
