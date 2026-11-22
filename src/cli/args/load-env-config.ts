import { parseAllowedIoRoots } from "../../utils/security-utils.js";
import type {
  McpServerConfig,
  DatabaseConfig,
  PoolConfig,
  OAuthConfig,
} from "../../types/index.js";

function parseBoundedInt(
  raw: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : undefined;
}

/**
 * Load configuration from environment variables
 */
export function loadEnvConfig(poolConfig: PoolConfig): { config: Partial<McpServerConfig>; databases: DatabaseConfig[]; oauth?: OAuthConfig } {
  const config: Partial<McpServerConfig> = {};
  const databases: DatabaseConfig[] = [];
  let oauth: OAuthConfig | undefined;

  const host = process.env["MCP_HOST"] ?? process.env["HOST"];
  if (host) config.host = host;

  const port = parseBoundedInt(process.env["MYSQLMCP_PORT"] ?? process.env["PORT"], 1, 65535);
  if (port !== undefined) config.port = port;

  const allowedIoRoots = process.env["ALLOWED_IO_ROOTS"];
  if (allowedIoRoots) {
    config.allowedIoRoots = parseAllowedIoRoots(allowedIoRoots);
  }

  if (process.env["TRUST_PROXY"] === "true") config.trustProxy = true;
  if (process.env["MCP_ENABLE_HSTS"] === "true") config.enableHSTS = true;

  const toolFilter = process.env["TOOL_FILTER"];
  if (toolFilter) config.toolFilter = toolFilter;

  const authToken = process.env["MCP_AUTH_TOKEN"];
  if (authToken) config.authToken = authToken;

  const metricsExport = process.env["MCP_METRICS_EXPORT"]?.trim().toLowerCase();
  if (metricsExport) {
    if (metricsExport === "prometheus") config.metricsExport = "prometheus";
    else if (metricsExport === "false" || metricsExport === "0") config.metricsExport = false;
    else if (metricsExport === "true" || metricsExport === "1") config.metricsExport = true;
  }

  if (process.env["OAUTH_ENABLED"] === "true") {
    oauth = {
      enabled: true,
      authorizationServerUrl: process.env["OAUTH_ISSUER"],
      issuer: process.env["OAUTH_ISSUER"],
      audience: process.env["OAUTH_AUDIENCE"],
      jwksUri: process.env["OAUTH_JWKS_URI"],
      clockTolerance: parseBoundedInt(process.env["OAUTH_CLOCK_TOLERANCE"], 0, 86400),
    };
  }

  const envHost = process.env["MYSQL_HOST"];
  const envUser = process.env["MYSQL_USER"];
  const envPassword = process.env["MYSQL_PASSWORD"];
  const envDatabase = process.env["MYSQL_DATABASE"];
  const envPort = parseBoundedInt(process.env["MYSQL_PORT"], 1, 65535) ?? 3306;
  const envPoolSize = parseBoundedInt(process.env["MYSQL_POOL_SIZE"], 1, 10000);

  if (envHost && envUser && envDatabase) {
    const envPoolConfig = { ...poolConfig };
    if (envPoolSize !== undefined) {
      envPoolConfig.connectionLimit = envPoolSize;
    }
    databases.push({
      type: "mysql",
      host: envHost,
      port: envPort,
      username: envUser,
      password: envPassword,
      database: envDatabase,
      pool: envPoolConfig,
    });
  }

  return { config, databases, oauth };
}
