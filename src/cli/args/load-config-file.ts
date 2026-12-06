import { logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type {
  McpServerConfig,
  DatabaseConfig,
  OAuthConfig,
} from "../../types/index.js";

const DatabaseEntrySchema = z.object({
  type: z.literal("mysql"),
  host: z.string().optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().optional(),
  password: z.string().optional(),
  database: z.string().optional(),
  connectionString: z.string().optional(),
  pool: z.record(z.string(), z.unknown()).optional(),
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
  message: "auditConfig.logPath must be a non-empty string when auditConfig.enabled is true",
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
    if (configPath.endsWith(".yaml") || configPath.endsWith(".yml")) {
      const yaml = (await import("yaml")).default;
      parsed = yaml.parse(fileContent);
    } else {
      parsed = JSON.parse(fileContent);
    }
    const validated = ConfigFileSchema.parse(parsed);
    if (!isLoadedConfig(validated)) {
      throw new Error("Config file must contain an object");
    }
    return validated;
  } catch (error) {
    logger.error(`Failed to load config file: ${configPath}`, {
      error: error instanceof Error ? error : new Error(String(error)),
      module: "CLI",
    });
    throw error instanceof Error ? error : new Error(String(error));
  }
}
