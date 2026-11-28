import { logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import fs from "node:fs";
import yaml from "yaml";
import { z } from "zod";
import type {
  McpServerConfig,
  DatabaseConfig,
  OAuthConfig,
} from "../../types/index.js";

const ConfigFileSchema = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
  transport: z.enum(["stdio", "http", "sse"]).optional(),
  port: z.number().optional(),
  host: z.string().optional(),
  databases: z.array(z.record(z.string(), z.unknown())).optional(),
  oauth: z.record(z.string(), z.unknown()).optional(),
  authToken: z.string().optional(),
  stateless: z.boolean().optional(),
  enableHSTS: z.boolean().optional(),
  trustProxy: z.boolean().optional(),
  metricsExport: z.union([z.literal("prometheus"), z.boolean()]).optional(),
  toolFilter: z.string().optional(),
  auditConfig: z.record(z.string(), z.unknown()).optional(),
  allowedIoRoots: z.array(z.string()).optional(),
}).loose();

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
      parsed = yaml.parse(fileContent);
    } else {
      parsed = JSON.parse(fileContent);
    }
    
    // Validate config at the boundary
    const validated = ConfigFileSchema.parse(parsed);
    
    // We can safely return this matching our expected types, 
    // letting Zod handle the boundary validation
    if (!isLoadedConfig(validated)) {
      throw new Error("Config file must contain an object");
    }
    return validated;
  } catch (error) {
    logger.error(`Failed to load config file: ${configPath}`, {
      error: error instanceof Error ? error : new Error(String(error)),
      module: "CLI",
    });
    process.exit(1);
  }
}
