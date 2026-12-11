import { parseAllowedIoRoots } from "../../utils/security-utils.js";
import { isPlaceholderAuthToken } from "../../auth/scopes.js";
import type {
  McpServerConfig,
  DatabaseConfig,
  PoolConfig,
  OAuthConfig,
} from "../../types/index.js";

export function parseBoundedInt(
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

export function parseMetricsExportValue(
  raw: string,
  sourceLabel = "--metrics-export",
): "prometheus" | false {
  const norm = raw.trim().toLowerCase();
  if (norm === "prometheus" || norm === "true" || norm === "1") return "prometheus";
  if (norm === "false" || norm === "0" || norm === "no" || norm === "off" || norm === "") {
    return false;
  }
  const prefix = sourceLabel === "--metrics-export" ? "CRITICAL ERROR: " : "";
  throw new Error(
    `${prefix}Invalid ${sourceLabel} value '${raw}'. Expected 'prometheus', 'true', or 'false'.`,
  );
}

function parseEnvBoolean(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase();
  if (norm === "true" || norm === "1") return true;
  if (norm === "false" || norm === "0") return false;
  return undefined;
}

function parseStrictEnvBoolean(raw: string, envName: string): boolean {
  const parsed = parseEnvBoolean(raw);
  if (parsed !== undefined) return parsed;
  throw new Error(
    `Invalid ${envName} value '${raw}'. Expected 'true', 'false', '1', or '0'.`,
  );
}

function loadOauthEnvConfig(): Partial<OAuthConfig> | undefined {
  const oauthEnabled = parseEnvBoolean(process.env["OAUTH_ENABLED"]);
  const oauthIssuer = process.env["OAUTH_ISSUER"];
  const oauthAudience = process.env["OAUTH_AUDIENCE"];
  const oauthJwksUri = process.env["OAUTH_JWKS_URI"];
  const oauthClockTolerance = parseBoundedInt(process.env["OAUTH_CLOCK_TOLERANCE"], 0, 86400);
  if (
    oauthEnabled === undefined &&
    oauthIssuer === undefined &&
    oauthAudience === undefined &&
    oauthJwksUri === undefined &&
    oauthClockTolerance === undefined
  ) {
    return undefined;
  }
  return {
    ...(oauthEnabled !== undefined ? { enabled: oauthEnabled } : {}),
    ...(oauthIssuer !== undefined ? { authorizationServerUrl: oauthIssuer, issuer: oauthIssuer } : {}),
    ...(oauthAudience !== undefined ? { audience: oauthAudience } : {}),
    ...(oauthJwksUri !== undefined ? { jwksUri: oauthJwksUri } : {}),
    ...(oauthClockTolerance !== undefined ? { clockTolerance: oauthClockTolerance } : {}),
  };
}

/**
 * Load configuration from environment variables
 */
export function loadEnvConfig(
  poolConfig: PoolConfig,
  cliPoolSizeExplicit = false,
): { config: Partial<McpServerConfig>; databases: DatabaseConfig[]; oauth?: Partial<OAuthConfig> } {
  const config: Partial<McpServerConfig> = {};
  const databases: DatabaseConfig[] = [];

  const host = (process.env["MCP_HOST"] ?? process.env["HOST"])?.trim();
  if (host) config.host = host;

  const port = parseBoundedInt(process.env["MYSQLMCP_PORT"] ?? process.env["PORT"], 1, 65535);
  if (port !== undefined) config.port = port;

  const allowedIoRoots = process.env["ALLOWED_IO_ROOTS"];
  if (allowedIoRoots) {
    const parsedRoots = parseAllowedIoRoots(allowedIoRoots);
    if (parsedRoots !== undefined) config.allowedIoRoots = parsedRoots;
  }

  const trustProxy = parseEnvBoolean(process.env["TRUST_PROXY"]);
  if (trustProxy !== undefined) config.trustProxy = trustProxy;
  const enableHsts = parseEnvBoolean(process.env["MCP_ENABLE_HSTS"]);
  if (enableHsts !== undefined) config.enableHSTS = enableHsts;

  const toolFilter = process.env["TOOL_FILTER"];
  if (toolFilter) config.toolFilter = toolFilter;

  const authToken = process.env["MCP_AUTH_TOKEN"];
  if (authToken !== undefined) {
    const trimmedAuthToken = authToken.trim();
    if (trimmedAuthToken === "") {
      throw new Error("MCP_AUTH_TOKEN must not be blank or whitespace-only");
    }
    if (isPlaceholderAuthToken(trimmedAuthToken)) {
      throw new Error("MCP_AUTH_TOKEN must not use a placeholder value");
    }
    config.authToken = trimmedAuthToken;
  }

  const metricsExportRaw = process.env["MCP_METRICS_EXPORT"];
  if (metricsExportRaw !== undefined) {
    config.metricsExport = parseMetricsExportValue(metricsExportRaw, "MCP_METRICS_EXPORT");
  }

  const openTelemetryRaw = process.env["MCP_OPENTELEMETRY"];
  if (openTelemetryRaw !== undefined) {
    config.openTelemetry = parseStrictEnvBoolean(openTelemetryRaw, "MCP_OPENTELEMETRY");
  }

  const oauth = loadOauthEnvConfig();

  const envHost = process.env["MYSQL_HOST"];
  const envUser = process.env["MYSQL_USER"];
  const envPassword = process.env["MYSQL_PASSWORD"];
  const envDatabase = process.env["MYSQL_DATABASE"];
  const envPort = parseBoundedInt(process.env["MYSQL_PORT"], 1, 65535) ?? 3306;
  const envPoolSize = parseBoundedInt(process.env["MYSQL_POOL_SIZE"], 1, 10000);

  if (envHost && envUser && envDatabase) {
    const envPoolConfig = { ...poolConfig };
    if (envPoolSize !== undefined && !cliPoolSizeExplicit) {
      envPoolConfig.connectionLimit = envPoolSize;
    }
    databases.push({
      type: "mysql",
      host: envHost,
      port: envPort,
      username: envUser,
      ...(envPassword !== undefined ? { password: envPassword } : {}),
      database: envDatabase,
      pool: envPoolConfig,
    });
  }

  return { config, databases, ...(oauth !== undefined ? { oauth } : {}) };
}
