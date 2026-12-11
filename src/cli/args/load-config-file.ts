import { logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import { isPlaceholderAuthToken } from "../../auth/scopes.js";
import { parseMySQLConnectionString } from "../../server/mcp-server/config.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type {
  McpServerConfig,
  DatabaseConfig,
  PoolConfig,
  OAuthConfig,
} from "../../types/index.js";

const PoolConfigSchema = z.object({
  connectionLimit: z.number().int().positive().optional(),
  waitForConnections: z.boolean().optional(),
  queueLimit: z.number().int().nonnegative().optional(),
  acquireTimeout: z.number().int().positive().optional(),
  enableKeepAlive: z.boolean().optional(),
  keepAliveInitialDelay: z.number().int().nonnegative().optional(),
  idleTimeout: z.number().int().positive().optional(),
}).strict();

function toPoolConfig(raw: z.infer<typeof PoolConfigSchema>): PoolConfig {
  const out: PoolConfig = {};
  if (raw.connectionLimit !== undefined) out.connectionLimit = raw.connectionLimit;
  if (raw.waitForConnections !== undefined) out.waitForConnections = raw.waitForConnections;
  if (raw.queueLimit !== undefined) out.queueLimit = raw.queueLimit;
  if (raw.acquireTimeout !== undefined) out.acquireTimeout = raw.acquireTimeout;
  if (raw.enableKeepAlive !== undefined) out.enableKeepAlive = raw.enableKeepAlive;
  if (raw.keepAliveInitialDelay !== undefined) out.keepAliveInitialDelay = raw.keepAliveInitialDelay;
  if (raw.idleTimeout !== undefined) out.idleTimeout = raw.idleTimeout;
  return out;
}

const DatabaseEntrySchema = z.object({
  type: z.literal("mysql"),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  database: z.string().optional(),
  connectionString: z.string().optional(),
  pool: PoolConfigSchema.optional(),
  options: z.record(z.string(), z.unknown()).optional(),
}).strict();

const OAuthConfigSchema = z.object({
  enabled: z.boolean().optional(),
  authorizationServerUrl: z.string().trim().min(1).optional(),
  issuer: z.string().optional(),
  audience: z.string().optional(),
  jwksUri: z.string().optional(),
  clockTolerance: z.number().nonnegative().optional(),
  jwksCacheTtl: z.number().int().positive().optional(),
}).strict();

const AuditConfigSchema = z.object({
  enabled: z.boolean().optional(),
  logPath: z.string().trim().min(1).optional(),
  redact: z.boolean().optional(),
  auditReads: z.boolean().optional(),
  maxSizeBytes: z.number().int().min(0).optional(),
  backup: z.object({
    enabled: z.boolean().optional(),
    includeData: z.boolean().optional(),
    maxAgeDays: z.number().positive().optional(),
    maxCount: z.number().int().positive().optional(),
    maxDataSizeBytes: z.number().int().min(0).optional(),
  }).strict().optional(),
}).strict().refine((val) => val.enabled !== true || (typeof val.logPath === "string" && val.logPath.length > 0), {
  error: "auditConfig.logPath must be a non-empty string when auditConfig.enabled is true",
});

const ConfigFileSchema = z.object({
  name: z.string().trim().min(1, "name must not be empty or whitespace-only").optional(),
  version: z.string().optional(),
  transport: z.enum(["stdio", "http", "sse"]).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  host: z.string().trim().min(1, "host must not be empty or whitespace-only").optional(),
  databases: z.array(DatabaseEntrySchema).optional(),
  oauth: OAuthConfigSchema.optional(),
  authToken: z
    .string()
    .refine((v) => v.trim().length > 0, "authToken must not be empty or whitespace-only")
    .refine((v) => !isPlaceholderAuthToken(v.trim()), "authToken must not use a placeholder value")
    .optional(),
  stateless: z.boolean().optional(),
  enableHSTS: z.boolean().optional(),
  trustProxy: z.boolean().optional(),
  allowedHosts: z.array(z.string().trim().min(1)).optional(),
  corsOrigins: z.array(z.string().trim().min(1)).optional(),
  corsAllowCredentials: z.boolean().optional(),
  publicPaths: z.array(z.string().trim().min(1)).optional(),
  metricsExport: z
    .union([z.literal("prometheus"), z.boolean()])
    .transform((v) => (v === true ? ("prometheus" as const) : v))
    .optional(),
  openTelemetry: z.boolean().optional(),
  toolFilter: z.string().optional(),
  auditConfig: AuditConfigSchema.optional(),
  allowedIoRoots: z
    .array(
      z
        .string()
        .trim()
        .min(1, "allowedIoRoots entries must be non-empty paths")
        .refine(
          (p) => path.isAbsolute(p),
          "allowedIoRoots entries must be absolute paths",
        ),
    )
    .optional(),
}).strict();

type LoadedConfig = Partial<McpServerConfig> & {
  databases?: DatabaseConfig[];
  oauth?: OAuthConfig;
};

/** [BOUNDARY] Shape already validated by ConfigFileSchema above. */
function isLoadedConfig(val: unknown): val is LoadedConfig {
  return isRecord(val);
}

/**
 * Load configuration from a JSON or YAML file
 */
export async function loadConfigFile(configPath: string): Promise<LoadedConfig> {
  try {
    const fileContent = await fs.promises.readFile(configPath, "utf-8");
    let parsed: unknown;
    const lowerPath = configPath.toLowerCase();
    if (lowerPath.endsWith(".yaml") || lowerPath.endsWith(".yml")) {
      const yaml = (await import("yaml")).default;
      parsed = yaml.parse(fileContent);
    } else {
      parsed = JSON.parse(fileContent);
    }
    const validated = ConfigFileSchema.parse(parsed);
    if (!isLoadedConfig(validated)) {
      throw new Error("Config file must contain an object");
    }
    const loaded: LoadedConfig = { ...validated };
    if (Array.isArray(validated.databases)) {
      loaded.databases = validated.databases.map((db): DatabaseConfig => {
        if (typeof db.connectionString !== "string" || db.connectionString.trim() === "") {
          const entry: DatabaseConfig = { type: "mysql" };
          if (db.host !== undefined) entry.host = db.host;
          if (db.port !== undefined) entry.port = db.port;
          if (db.username !== undefined) entry.username = db.username;
          if (db.password !== undefined) entry.password = db.password;
          if (db.database !== undefined) entry.database = db.database;
          if (db.pool !== undefined) entry.pool = toPoolConfig(db.pool);
          if (db.options !== undefined) entry.options = db.options;
          return entry;
        }
        const parsedConn = parseMySQLConnectionString(db.connectionString);
        const entry: DatabaseConfig = { type: "mysql" };
        const host = db.host ?? parsedConn.host;
        const port = db.port ?? parsedConn.port;
        const username = db.username ?? parsedConn.username;
        const password = db.password ?? parsedConn.password;
        const database = db.database ?? parsedConn.database;
        if (host !== undefined) entry.host = host;
        if (port !== undefined) entry.port = port;
        if (username !== undefined) entry.username = username;
        if (password !== undefined) entry.password = password;
        if (database !== undefined) entry.database = database;
        if (db.pool !== undefined) entry.pool = toPoolConfig(db.pool);
        if (parsedConn.options !== undefined || db.options !== undefined) {
          entry.options = { ...parsedConn.options, ...db.options };
        }
        return entry;
      });
    }
    return loaded;
  } catch (error) {
    logger.error(`Failed to load config file: ${configPath}`, {
      error: error instanceof Error ? error : new Error(String(error)),
      module: "CLI",
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
}
