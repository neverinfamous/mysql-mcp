import { z } from "zod";
import { BaseOutputSchema } from "../output-schemas.js";
import { stripUnknownKeys } from "./servers-rules.js";
import { toRecord } from "../../../../utils/type-guards.js";

const PROXYSQL_COMMANDS = [
  "LOAD MYSQL USERS TO RUNTIME",
  "SAVE MYSQL USERS TO DISK",
  "LOAD MYSQL USERS FROM DISK",
  "LOAD MYSQL USERS FROM CONFIG",
  "LOAD MYSQL SERVERS TO RUNTIME",
  "SAVE MYSQL SERVERS TO DISK",
  "LOAD MYSQL SERVERS FROM DISK",
  "LOAD MYSQL SERVERS FROM CONFIG",
  "LOAD MYSQL QUERY RULES TO RUNTIME",
  "SAVE MYSQL QUERY RULES TO DISK",
  "LOAD MYSQL QUERY RULES FROM DISK",
  "LOAD MYSQL QUERY RULES FROM CONFIG",
  "LOAD MYSQL VARIABLES TO RUNTIME",
  "SAVE MYSQL VARIABLES TO DISK",
  "LOAD MYSQL VARIABLES FROM DISK",
  "LOAD MYSQL VARIABLES FROM CONFIG",
  "LOAD ADMIN VARIABLES TO RUNTIME",
  "SAVE ADMIN VARIABLES TO DISK",
  "LOAD ADMIN VARIABLES FROM DISK",
  "LOAD ADMIN VARIABLES FROM CONFIG",
  "PROXYSQL FLUSH QUERY CACHE",
  "PROXYSQL FLUSH LOGS",
] as const;

export const ProxySQLCommandInputSchemaBase = z
  .object({
    command: z
      .string()
      .max(256)
      .optional()
      .describe(
        "ProxySQL admin command to execute. Valid commands: LOAD/SAVE <item> TO RUNTIME/DISK, LOAD <item> FROM DISK/CONFIG (where <item> is MYSQL USERS, MYSQL SERVERS, MYSQL QUERY RULES, MYSQL VARIABLES, ADMIN VARIABLES), PROXYSQL FLUSH QUERY CACHE, PROXYSQL FLUSH LOGS. Anti-Hallucination Hint: use 'command', not 'query' or 'sql'.",
      ),
    sql: z.string().max(256).optional().describe("Alias for command"),
    query: z.string().max(256).optional().describe("Alias for command"),
    statement: z.string().max(256).optional().describe("Alias for command"),
    action: z.string().max(256).optional().describe("Alias for command"),
    cmd: z.string().max(256).optional().describe("Alias for command"),
  })
  .strict();

const COMMAND_NOISE_KEYS = [
  "sql", "query", "statement", "action", "cmd",
  "limit", "count", "max", "top", "rows", "size", "take",
  "sort", "orderBy", "order_by",
  "database", "schema", "table", "status", "stats", "variables",
  "filter", "pattern", "search", "like", "name",
  "user", "username", "hostgroup", "hostgroup_id",
  "server", "host", "port", "id", "rule_id", "match_digest", "digest",
] as const;

export const ProxySQLCommandInputSchema = z.preprocess(
  (val: unknown) => {
    if (typeof val === "string") {
      return { command: val.toUpperCase().replace(/\bMEMORY\b/g, "RUNTIME") };
    }
    if (typeof val !== "object" || val === null) return val ?? {};
    const result = { ...toRecord(val) };

    if (result["command"] === undefined) {
      result["command"] =
        result["sql"] ??
        result["query"] ??
        result["statement"] ??
        result["action"] ??
        result["cmd"];
    }
    stripUnknownKeys(result, COMMAND_NOISE_KEYS);

    if (typeof result["command"] === "string") {
      result["command"] = result["command"]
        .toUpperCase()
        .replace(/\bMEMORY\b/g, "RUNTIME");
    }
    return result;
  },
  z
    .object({
      command: z
        .enum(PROXYSQL_COMMANDS)
        .describe(
          "ProxySQL admin command to execute. Anti-Hallucination Hint: use 'command', not 'query' or 'sql'.",
        ),
    })
    .strict(),
);

export type ProxySQLCommand = z.infer<
  typeof ProxySQLCommandInputSchema
>["command"];

// =============================================================================
// Tool Output Schemas
// =============================================================================

export const ProxySQLStatusOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      summary: z.boolean(),
      version: z.string(),
      uptime: z.string(),
      stats: z.array(z.record(z.string(), z.unknown())),
      totalVarsAvailable: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLRuntimeStatusOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      summary: z.boolean(),
      version: z.string(),
      adminVariables: z.array(z.record(z.string(), z.unknown())),
      totalAdminVarsAvailable: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLServersOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      servers: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLQueryRulesOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      queryRules: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLQueryDigestOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      queryDigests: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLConnectionPoolOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      connectionPools: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLUsersOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      users: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLGlobalVariablesOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      variables: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
      totalVarsAvailable: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLMemoryStatsOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      memoryStats: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});

export const ProxySQLCommandsOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      command: z.string(),
      message: z.string(),
    })
    .loose()
    .optional(),
});

export const ProxySQLProcessListOutputSchema = BaseOutputSchema.extend({
  data: z
    .object({
      processes: z.array(z.record(z.string(), z.unknown())),
      count: z.number(),
    })
    .loose()
    .optional(),
});
