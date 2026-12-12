/**
 * mysql-mcp - MySQL Connection Pool Option Builders
 */

import type mysql from "mysql2/promise";
import type { ConnectionPoolConfig } from "./connection-pool.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function normalizeSslOption(
  rawSsl: boolean | string | mysql.SslOptions | undefined,
): string | mysql.SslOptions | undefined {
  if (typeof rawSsl === "boolean") {
    return rawSsl ? {} : undefined;
  }
  if (typeof rawSsl === "string") {
    const lower = rawSsl.trim().toLowerCase();
    if (lower === "true" || lower === "1") return {};
    if (lower === "false" || lower === "0" || lower === "") return undefined;
    return rawSsl;
  }
  return rawSsl;
}

export function normalizeBooleanOption(
  raw: boolean | string | undefined,
): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return undefined;
}

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function buildMysqlPoolOptions(
  config: ConnectionPoolConfig,
): mysql.PoolOptions {
  const poolConfig = config.pool ?? {};
  const sslOption = normalizeSslOption(config.ssl);
  const explicitPublicKeyRetrieval = normalizeBooleanOption(
    config.allowPublicKeyRetrieval,
  );
  // [BOUNDARY]: Auto-enable allowPublicKeyRetrieval only on loopback without TLS to prevent MITM credential exposure on remote hosts.
  const allowPublicKeyRetrieval =
    explicitPublicKeyRetrieval ??
    (sslOption === undefined && isLoopbackHost(config.host) ? true : undefined);
  return {
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    connectionLimit: poolConfig.connectionLimit ?? 10,
    waitForConnections: poolConfig.waitForConnections ?? true,
    queueLimit: poolConfig.queueLimit ?? 100,
    connectTimeout: config.connectTimeout ?? 30000,
    charset: config.charset ?? "utf8mb4",
    timezone: config.timezone ?? "local",
    dateStrings: config.dateStrings ?? true,
    ...(sslOption !== undefined ? { ssl: sslOption } : {}),
    ...(allowPublicKeyRetrieval !== undefined
      ? { allowPublicKeyRetrieval }
      : {}),
    enableKeepAlive: poolConfig.enableKeepAlive ?? true,
    keepAliveInitialDelay: poolConfig.keepAliveInitialDelay ?? 0,
    ...(poolConfig.idleTimeout !== undefined
      ? { idleTimeout: poolConfig.idleTimeout }
      : {}),
    supportBigNumbers: true,
    bigNumberStrings: false,
    namedPlaceholders: false,
    Promise: Promise,
  };
}
