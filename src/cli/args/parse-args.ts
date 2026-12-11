/**
 * CLI argument parsing — node:util parseArgs + Zod validation boundary.
 */
import { parseArgs as nodeParseArgs } from "node:util";

import { CLI_OPTIONS, PARSE_ARGS_CONFIG, scanCliFlag } from "./cli-options.js";
import type { validateCliArgs } from "./cli-schema.js";
import type {
  McpServerConfig,
  DatabaseConfig,
  PoolConfig,
  OAuthConfig,
} from "../../types/index.js";
import type { AuditConfig, BackupConfig } from "../../audit/types.js";
import type { logger as LoggerInstance } from "../../utils/logger.js";
import { getErrorCode, isStringArray } from "../../utils/type-guards.js";
import { isPlaceholderAuthToken } from "../../auth/scopes.js";
import { printHelp } from "./print-help.js";
import { cliVersion } from "../output.js";

function hasTopLevelFlag(argv: string[], flag: string, shortFlag?: string): boolean {
  return scanCliFlag(argv, flag, shortFlag).present;
}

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
  if (hasTopLevelFlag(argv, "--help", "-h")) {
    if (hasTopLevelFlag(argv, "--json")) {
      process.stdout.write(JSON.stringify(CLI_OPTIONS, null, 2) + "\n");
    } else {
      printHelp();
    }
    return { earlyExit: { config: {}, databases: [], oauth: undefined, shouldExit: true } };
  }
  if (hasTopLevelFlag(argv, "--version", "-v")) {
    return { values: { __earlyVersion: true } };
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
    if (
      code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ||
      code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" ||
      code === "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL"
    ) {
      process.stderr.write(
        `🛠️ AUTONOMOUS HEALING: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      printHelp();
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function buildCliDatabases(
  validated: ReturnType<typeof validateCliArgs>,
  poolConfig: PoolConfig,
  parseMySQLConnectionString: (connStr: string) => DatabaseConfig,
  parseBoundedInt: (raw: string | undefined, min: number, max: number) => number | undefined,
  cliLogger: typeof LoggerInstance,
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
  const explicitPort = validated["mysql-port"];
  const mysqlUser = validated["mysql-user"];
  const mysqlPassword = validated["mysql-password"];
  const mysqlDatabase = validated["mysql-database"];

  if (
    mysqlHost ||
    explicitPort !== undefined ||
    mysqlUser ||
    mysqlPassword !== undefined ||
    mysqlDatabase
  ) {
    const host = mysqlHost ?? process.env["MYSQL_HOST"] ?? "localhost";
    const port = explicitPort ?? parseBoundedInt(process.env["MYSQL_PORT"], 1, 65535) ?? 3306;
    const user = mysqlUser ?? process.env["MYSQL_USER"];
    const password = mysqlPassword ?? process.env["MYSQL_PASSWORD"];
    const database = mysqlDatabase ?? process.env["MYSQL_DATABASE"];
    if (user && database) {
      cliDatabases.push({
        type: "mysql",
        host,
        port,
        username: user,
        ...(password !== undefined ? { password } : {}),
        database,
        pool: poolConfig,
      });
    } else {
      cliLogger.warn(
        "Partial MySQL CLI flags ignored: both --mysql-user (or MYSQL_USER) and --mysql-database (or MYSQL_DATABASE) are required.",
      );
    }
  }
  return cliDatabases;
}

type PartialAuditConfig = Partial<Omit<AuditConfig, "backup">> & {
  backup?: Partial<BackupConfig> | undefined;
};

function buildCliAuditLayer(
  validated: ReturnType<typeof validateCliArgs>,
): PartialAuditConfig | undefined {
  const rawAuditLog = validated["audit-log"];
  if (rawAuditLog?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --audit-log cannot be blank.");
  }
  const normalizedAuditLog = rawAuditLog !== undefined ? rawAuditLog.trim() : undefined;

  const hasBackupFlags =
    validated["audit-backup"] !== undefined ||
    validated["audit-backup-data"] !== undefined ||
    validated["audit-backup-max-size"] !== undefined;
  const hasAuditFlags =
    normalizedAuditLog !== undefined ||
    validated["audit-redact"] !== undefined ||
    validated["audit-reads"] !== undefined ||
    validated["audit-log-max-size"] !== undefined ||
    hasBackupFlags;
  if (!hasAuditFlags) return undefined;

  const backupLayer: Partial<BackupConfig> | undefined = hasBackupFlags
    ? {
        ...(validated["audit-backup"] !== undefined ? { enabled: validated["audit-backup"] } : {}),
        ...(validated["audit-backup-data"] !== undefined
          ? { includeData: validated["audit-backup-data"] }
          : {}),
        ...(validated["audit-backup-max-size"] !== undefined
          ? { maxDataSizeBytes: validated["audit-backup-max-size"] }
          : {}),
      }
    : undefined;

  return {
    ...(normalizedAuditLog !== undefined
      ? { enabled: true, logPath: normalizedAuditLog }
      : {}),
    ...(validated["audit-redact"] !== undefined ? { redact: validated["audit-redact"] } : {}),
    ...(validated["audit-reads"] !== undefined ? { auditReads: validated["audit-reads"] } : {}),
    ...(validated["audit-log-max-size"] !== undefined
      ? { maxSizeBytes: validated["audit-log-max-size"] }
      : {}),
    ...(backupLayer !== undefined ? { backup: backupLayer } : {}),
  };
}

function buildCliConfigAndOauth(
  validated: ReturnType<typeof validateCliArgs>,
  deps: {
    parseMetricsExportValue: (raw: string, flag: string) => boolean | "prometheus";
    parseAllowedIoRoots: (raw: string | undefined) => string[] | undefined;
    logger: typeof LoggerInstance;
  },
): {
  cliConfig: Partial<McpServerConfig>;
  cliOauth: Partial<OAuthConfig> | undefined;
  cliAudit: PartialAuditConfig | undefined;
} {
  if (validated.config?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --config cannot be blank.");
  }
  if (validated["allowed-io-roots"]?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --allowed-io-roots cannot be blank.");
  }
  if (validated["server-host"]?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --server-host cannot be blank.");
  }
  if (validated.name?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --name cannot be blank.");
  }
  if (validated["auth-token"]?.trim() === "") {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --auth-token cannot be blank.");
  }
  if (validated["auth-token"] !== undefined && isPlaceholderAuthToken(validated["auth-token"].trim())) {
    throw new Error("🛠️ AUTONOMOUS HEALING: CRITICAL ERROR: --auth-token cannot use a placeholder value.");
  }

  const cliConfig: Partial<McpServerConfig> = {};
  const cliAudit = buildCliAuditLayer(validated);

  if (validated["metrics-export"] !== undefined) {
    cliConfig.metricsExport = deps.parseMetricsExportValue(
      validated["metrics-export"],
      "--metrics-export",
    );
  }

  if (validated.transport) cliConfig.transport = validated.transport;
  if (validated.port !== undefined) cliConfig.port = validated.port;
  if (validated["server-host"] !== undefined) cliConfig.host = validated["server-host"].trim();
  if (validated["tool-filter"] !== undefined) cliConfig.toolFilter = validated["tool-filter"];
  if (validated.name !== undefined) cliConfig.name = validated.name.trim();
  if (validated["auth-token"] !== undefined) cliConfig.authToken = validated["auth-token"].trim();
  if (validated.stateless) cliConfig.stateless = true;
  if (validated["enable-hsts"]) cliConfig.enableHSTS = true;
  if (validated["trust-proxy"]) cliConfig.trustProxy = true;
  if (validated.opentelemetry) cliConfig.openTelemetry = true;
  if (validated["allowed-io-roots"]) {
    const parsedRoots = deps.parseAllowedIoRoots(validated["allowed-io-roots"]);
    if (parsedRoots !== undefined) cliConfig.allowedIoRoots = parsedRoots;
  }
  if (validated["log-level"] && !validated["dump-config"]) {
    deps.logger.setLevel(validated["log-level"]);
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

  return { cliConfig, cliOauth, cliAudit };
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
  fileAudit: PartialAuditConfig | undefined,
  envAudit: PartialAuditConfig | undefined,
  cliAudit: PartialAuditConfig | undefined,
): McpServerConfig["auditConfig"] {
  if (!fileAudit && !envAudit && !cliAudit) return undefined;
  const merged = mergeDefined<Omit<AuditConfig, "backup">>(fileAudit, envAudit, cliAudit);
  const hasBackup = Boolean(fileAudit?.backup ?? envAudit?.backup ?? cliAudit?.backup);
  return {
    enabled: false,
    logPath: "",
    redact: false,
    auditReads: false,
    maxSizeBytes: 10 * 1024 * 1024,
    ...merged,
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

function mergeFileDatabasePools(
  fileDatabases: DatabaseConfig[],
  validated: ReturnType<typeof validateCliArgs>,
  poolConfig: PoolConfig,
  envPoolSize: number | undefined,
): DatabaseConfig[] {
  const hasCliPoolOverride =
    validated["pool-size"] !== undefined ||
    validated["pool-queue-limit"] !== undefined ||
    validated["pool-timeout"] !== undefined ||
    envPoolSize !== undefined;
  return fileDatabases.map((db) => ({
    ...db,
    pool: {
      ...(db.pool ?? {}),
      ...(hasCliPoolOverride
        ? {
            ...(validated["pool-size"] !== undefined || envPoolSize !== undefined
              ? { connectionLimit: poolConfig.connectionLimit }
              : {}),
            ...(validated["pool-queue-limit"] !== undefined
              ? { queueLimit: poolConfig.queueLimit }
              : {}),
            ...(validated["pool-timeout"] !== undefined
              ? { acquireTimeout: poolConfig.acquireTimeout }
              : {}),
          }
        : db.pool === undefined
          ? poolConfig
          : {}),
    },
  }));
}

function runCliValidation(
  validateFn: typeof validateCliArgs,
  values: Record<string, string | boolean | string[] | undefined>,
): ReturnType<typeof validateCliArgs> {
  try {
    return validateFn(values);
  } catch (err: unknown) {
    if (err instanceof Error) {
      process.stderr.write(`🛠️ AUTONOMOUS HEALING: Validation error: ${err.message}\n`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

function handleEarlyCliFlags(
  validated: ReturnType<typeof validateCliArgs>,
  defaultVersion: string,
): {
  config: Partial<McpServerConfig>;
  databases: DatabaseConfig[];
  oauth: OAuthConfig | undefined;
  shouldExit: boolean;
} | undefined {
  if (validated.help === true) {
    if (validated.json === true) {
      process.stdout.write(JSON.stringify(CLI_OPTIONS, null, 2) + "\n");
    } else {
      printHelp();
    }
    return { config: {}, databases: [], oauth: undefined, shouldExit: true };
  }
  if (validated.version === true) {
    cliVersion(defaultVersion);
    return { config: {}, databases: [], oauth: undefined, shouldExit: true };
  }
  return undefined;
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
  if (raw.values?.["__earlyVersion"] === true) {
    const { DEFAULT_CONFIG } = await import("../../server/mcp-server/config.js");
    cliVersion(DEFAULT_CONFIG.version);
    return { config: {}, databases: [], oauth: undefined, shouldExit: true };
  }

  const [
    { validateCliArgs: validateFn },
    { parseMySQLConnectionString, DEFAULT_CONFIG },
    { loadEnvConfig, parseBoundedInt, parseMetricsExportValue },
    { parseAllowedIoRoots },
    { logger },
  ] = await Promise.all([
    import("./cli-schema.js"),
    import("../../server/mcp-server/config.js"),
    import("./load-env-config.js"),
    import("../../utils/security-utils.js"),
    import("../../utils/logger.js"),
  ]);

  const validated = runCliValidation(validateFn, raw.values ?? {});
  const earlyValidatedExit = handleEarlyCliFlags(validated, DEFAULT_CONFIG.version);
  if (earlyValidatedExit) return earlyValidatedExit;

  const envPoolSize = parseBoundedInt(process.env["MYSQL_POOL_SIZE"], 1, 10000);
  const poolConfig: PoolConfig = {
    connectionLimit: validated["pool-size"] ?? envPoolSize ?? 10,
    waitForConnections: true,
    queueLimit: validated["pool-queue-limit"] ?? 0,
    ...(validated["pool-timeout"] !== undefined ? { acquireTimeout: validated["pool-timeout"] } : {}),
  };

  const cliDatabases = buildCliDatabases(validated, poolConfig, parseMySQLConnectionString, parseBoundedInt, logger);
  const { cliConfig, cliOauth, cliAudit } = buildCliConfigAndOauth(validated, {
    parseMetricsExportValue,
    parseAllowedIoRoots,
    logger,
  });
  const fileConfigData: Partial<McpServerConfig> & { databases?: DatabaseConfig[]; oauth?: OAuthConfig } =
    validated.config ? await (await import("./load-config-file.js")).loadConfigFile(validated.config) : {};
  const { databases: fileDatabases = [], oauth: fileOauth, ...fileConfig } = fileConfigData;
  const { config: envConfig, databases: envDatabases, oauth: envOauth } = loadEnvConfig(poolConfig, validated["pool-size"] !== undefined);

  const mergedAudit = buildMergedAuditConfig(fileConfig.auditConfig, envConfig.auditConfig, cliAudit);
  // [INVARIANT]: Scalar/audit/OAuth config merges defaults < file < env < CLI, whereas databases uses exclusive fallback (CLI -> env -> file).
  const config = { ...DEFAULT_CONFIG, ...fileConfig, ...envConfig, ...cliConfig, ...(mergedAudit ? { auditConfig: mergedAudit } : {}) };
  const resolvedFileDatabases = mergeFileDatabasePools(fileDatabases, validated, poolConfig, envPoolSize);
  const databases = cliDatabases.length > 0 ? cliDatabases : envDatabases.length > 0 ? envDatabases : resolvedFileDatabases;

  const mergedOauthRaw = mergeDefined<OAuthConfig>(fileOauth, envOauth, cliOauth);
  const activateOauthFromCli = Boolean(cliOauth && validated["oauth-enabled"] !== false);
  const oauth =
    Object.keys(mergedOauthRaw).length > 0 && (mergedOauthRaw.enabled === true || activateOauthFromCli)
      ? { ...mergedOauthRaw, enabled: true }
      : undefined;

  return { config, databases, oauth, shouldExit: false, dumpConfig: Boolean(validated["dump-config"]) };
}
