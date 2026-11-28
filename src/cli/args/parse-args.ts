/**
 * CLI argument parsing — node:util parseArgs + Zod validation boundary.
 *
 * Replaces the manual for/switch parser with the stdlib parser
 * backed by the Phase 1 option registry and Zod coercion.
 */
import { parseArgs as nodeParseArgs } from "node:util";

import { PARSE_ARGS_CONFIG, CLI_OPTIONS } from "./cli-options.js";
import { validateCliArgs } from "./cli-schema.js";
import {
  parseMySQLConnectionString,
  DEFAULT_CONFIG,
} from "../../server/mcp-server/index.js";
import type {
  McpServerConfig,
  DatabaseConfig,
  PoolConfig,
  OAuthConfig,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { getErrorCode, isStringArray } from "../../utils/type-guards.js";
import { parseAllowedIoRoots } from "../../utils/security-utils.js";
import { loadConfigFile } from "./load-config-file.js";
import { loadEnvConfig } from "./load-env-config.js";
import { printHelp } from "./print-help.js";
import { cliVersion } from "../output.js";

function parseRawCliArgs(
  argv: string[],
): {
  values?: Record<string, string | boolean | string[] | undefined>;
  earlyExit?: {
    config: Partial<McpServerConfig>;
    databases: DatabaseConfig[];
    oauth: OAuthConfig | undefined;
    shouldExit: boolean;
  };
} {
  if (argv.includes("--help") || argv.includes("-h")) {
    if (argv.includes("--json")) {
      process.stdout.write(JSON.stringify(CLI_OPTIONS, null, 2) + "\n");
    } else {
      printHelp();
    }
    return { earlyExit: { config: {}, databases: [], oauth: undefined, shouldExit: true } };
  }
  if (argv.includes("--version") || argv.includes("-v")) {
    cliVersion(DEFAULT_CONFIG.version);
    return { earlyExit: { config: {}, databases: [], oauth: undefined, shouldExit: true } };
  }

  try {
    const result = nodeParseArgs({
      args: argv,
      options: PARSE_ARGS_CONFIG,
      strict: true,
      allowPositionals: false,
    });
    const values: Record<string, string | boolean | string[] | undefined> = {};
    for (const [k, v] of Object.entries(result.values)) {
      if (typeof v === "string" || typeof v === "boolean" || isStringArray(v)) {
        values[k] = v;
      } else if (v === undefined) {
        values[k] = undefined;
      }
    }
    return { values };
  } catch (err: unknown) {
    const code = getErrorCode(err);
    if (code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      printHelp();
      process.exit(1);
    }
    throw err;
  }
}

function buildCliDatabases(
  validated: ReturnType<typeof validateCliArgs>,
  poolConfig: PoolConfig,
): DatabaseConfig[] {
  const cliDatabases: DatabaseConfig[] = [];
  if (validated.mysql) {
    for (const connStr of validated.mysql) {
      const dbConfig = parseMySQLConnectionString(connStr);
      dbConfig.pool = poolConfig;
      cliDatabases.push(dbConfig);
    }
  }

  const mysqlHost = validated["mysql-host"];
  const mysqlPort = validated["mysql-port"] ?? 3306;
  const mysqlUser = validated["mysql-user"];
  const mysqlPassword = validated["mysql-password"];
  const mysqlDatabase = validated["mysql-database"];

  if (mysqlHost || mysqlUser || mysqlDatabase) {
    const host = mysqlHost ?? process.env["MYSQL_HOST"] ?? "localhost";
    const user = mysqlUser ?? process.env["MYSQL_USER"];
    const password = mysqlPassword ?? process.env["MYSQL_PASSWORD"];
    const database = mysqlDatabase ?? process.env["MYSQL_DATABASE"];
    if (user && database) {
      cliDatabases.push({
        type: "mysql",
        host,
        port: mysqlPort,
        username: user,
        ...(password !== undefined ? { password } : {}),
        database,
        pool: poolConfig,
      });
    }
  }
  return cliDatabases;
}

function parseMetricsExportValue(raw: string): "prometheus" | boolean | undefined {
  const norm = raw.trim().toLowerCase();
  if (norm === "prometheus") return "prometheus";
  if (norm === "false" || norm === "0" || norm === "no" || norm === "off" || norm === "") {
    return false;
  }
  return true;
}

function buildCliConfigAndOauth(
  validated: ReturnType<typeof validateCliArgs>,
): { cliConfig: Partial<McpServerConfig>; cliOauth: Partial<OAuthConfig> | undefined } {
  const cliConfig: Partial<McpServerConfig> = {};

  if (validated["audit-log"]) {
    cliConfig.auditConfig = {
      enabled: true,
      logPath: validated["audit-log"],
      redact: validated["audit-redact"] ?? false,
      auditReads: validated["audit-reads"] ?? false,
      maxSizeBytes: validated["audit-log-max-size"] ?? 10 * 1024 * 1024,
      ...(validated["audit-backup"]
        ? {
            backup: {
              enabled: true,
              includeData: validated["audit-backup-data"] ?? false,
              maxAgeDays: 30,
              maxCount: 1000,
              maxDataSizeBytes: validated["audit-backup-max-size"] ?? 50 * 1024 * 1024,
            },
          }
        : {}),
    };
  }

  if (validated["metrics-export"] !== undefined) {
    const parsedMetrics = parseMetricsExportValue(validated["metrics-export"]);
    if (parsedMetrics !== undefined) cliConfig.metricsExport = parsedMetrics;
  }

  if (validated.transport) cliConfig.transport = validated.transport;
  if (validated.port !== undefined) cliConfig.port = validated.port;
  if (validated["server-host"]) cliConfig.host = validated["server-host"];
  if (validated["tool-filter"]) cliConfig.toolFilter = validated["tool-filter"];
  if (validated.name) cliConfig.name = validated.name;
  if (validated["auth-token"]) cliConfig.authToken = validated["auth-token"];
  if (validated.stateless) cliConfig.stateless = true;
  if (validated["enable-hsts"]) cliConfig.enableHSTS = true;
  if (validated["trust-proxy"]) cliConfig.trustProxy = true;
  if (validated["allowed-io-roots"]) {
    const parsedRoots = parseAllowedIoRoots(validated["allowed-io-roots"]);
    if (parsedRoots !== undefined) cliConfig.allowedIoRoots = parsedRoots;
  }
  if (validated["log-level"]) {
    logger.setLevel(validated["log-level"]);
  }

  const hasOauth =
    Boolean(validated["oauth-enabled"]) ||
    Boolean(validated["oauth-issuer"]) ||
    Boolean(validated["oauth-audience"]) ||
    Boolean(validated["oauth-jwks-uri"]) ||
    validated["oauth-clock-tolerance"] !== undefined;
  const cliOauth: Partial<OAuthConfig> | undefined = hasOauth
    ? {
        ...(validated["oauth-enabled"] ? { enabled: true } : {}),
        ...(validated["oauth-issuer"]
          ? { authorizationServerUrl: validated["oauth-issuer"], issuer: validated["oauth-issuer"] }
          : {}),
        ...(validated["oauth-audience"] ? { audience: validated["oauth-audience"] } : {}),
        ...(validated["oauth-jwks-uri"] ? { jwksUri: validated["oauth-jwks-uri"] } : {}),
        ...(validated["oauth-clock-tolerance"] !== undefined
          ? { clockTolerance: validated["oauth-clock-tolerance"] }
          : {}),
      }
    : undefined;

  return { cliConfig, cliOauth };
}

function mergeDefined<T extends object>(...layers: (Partial<T> | undefined)[]): Partial<T> {
  const result: Partial<T> = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v === undefined) continue;
      Object.defineProperty(result, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}

function buildMergedAuditConfig(
  fileAudit: McpServerConfig["auditConfig"],
  envAudit: McpServerConfig["auditConfig"],
  cliAudit: McpServerConfig["auditConfig"],
): McpServerConfig["auditConfig"] {
  if (!fileAudit && !envAudit && !cliAudit) return undefined;
  const hasBackup = Boolean(fileAudit?.backup ?? envAudit?.backup ?? cliAudit?.backup);
  return {
    enabled: false,
    logPath: "",
    redact: false,
    auditReads: false,
    maxSizeBytes: 10 * 1024 * 1024,
    ...mergeDefined(fileAudit, envAudit, cliAudit),
    ...(hasBackup
      ? {
          backup: {
            enabled: false,
            includeData: false,
            maxAgeDays: 30,
            maxCount: 1000,
            maxDataSizeBytes: 50 * 1024 * 1024,
            ...mergeDefined(fileAudit?.backup, envAudit?.backup, cliAudit?.backup),
          },
        }
      : {}),
  };
}

/**
 * Parse command line arguments
 */
export async function parseArgs(argv: string[] = process.argv.slice(2)): Promise<{
  config: Partial<McpServerConfig>;
  databases: DatabaseConfig[];
  oauth: OAuthConfig | undefined;
  shouldExit: boolean;
  dumpConfig?: boolean;
}> {
  const raw = parseRawCliArgs(argv);
  if (raw.earlyExit) return raw.earlyExit;

  let validated;
  try {
    validated = validateCliArgs(raw.values ?? {});
  } catch (err: unknown) {
    if (err instanceof Error) {
      process.stderr.write(`Validation error: ${err.message}\n`);
    }
    process.exit(1);
  }

  const poolConfig: PoolConfig = {
    connectionLimit: validated["pool-size"] ?? 10,
    waitForConnections: true,
    queueLimit: validated["pool-queue-limit"] ?? 0,
    ...(validated["pool-timeout"] !== undefined ? { acquireTimeout: validated["pool-timeout"] } : {}),
  };

  const cliDatabases = buildCliDatabases(validated, poolConfig);
  const { cliConfig, cliOauth } = buildCliConfigAndOauth(validated);
  const fileConfigData: Partial<McpServerConfig> & { databases?: DatabaseConfig[]; oauth?: OAuthConfig } =
    validated.config ? await loadConfigFile(validated.config) : {};
  const { databases: fileDatabases = [], oauth: fileOauth, ...fileConfig } = fileConfigData;
  const { config: envConfig, databases: envDatabases, oauth: envOauth } = loadEnvConfig(poolConfig);

  const mergedAudit = buildMergedAuditConfig(fileConfig.auditConfig, envConfig.auditConfig, cliConfig.auditConfig);
  const config = {
    ...DEFAULT_CONFIG,
    ...fileConfig,
    ...envConfig,
    ...cliConfig,
    ...(mergedAudit ? { auditConfig: mergedAudit } : {}),
  };

  const databases =
    cliDatabases.length > 0
      ? cliDatabases
      : envDatabases.length > 0
        ? envDatabases
        : fileDatabases;

  const mergedOauthRaw = mergeDefined<OAuthConfig>(fileOauth, envOauth, cliOauth);
  const oauth =
    Object.keys(mergedOauthRaw).length > 0 &&
    (mergedOauthRaw.enabled === true || Boolean(cliOauth && validated["oauth-enabled"] !== false))
      ? { enabled: true, ...mergedOauthRaw }
      : undefined;

  return { config, databases, oauth, shouldExit: false, dumpConfig: Boolean(validated["dump-config"]) };
}
