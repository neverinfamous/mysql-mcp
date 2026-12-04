import { isRecord } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import mysql from "mysql2/promise";
import type { ProxySQLConfig } from "../../schemas/proxysql.js";
import { invalidateWslHostIpCache, resolveWslHostIp } from "../../../../utils/wsl-host.js";

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "PROTOCOL_CONNECTION_LOST",
]);

let warnedDefaultCreds = false;

function parseProxySqlPort(raw: string | undefined): number {
  if (!raw || raw.trim() === "") return 6032;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new ValidationError(`Invalid PROXYSQL_PORT '${raw}': must be an integer between 1 and 65535`);
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) {
    throw new ValidationError(`Invalid PROXYSQL_PORT '${raw}': must be an integer between 1 and 65535`);
  }
  return n;
}

export function getProxySQLConfig(): ProxySQLConfig {
  const user = process.env["PROXYSQL_USER"] ?? "admin";
  const password = process.env["PROXYSQL_PASSWORD"] ?? "admin";
  if (!warnedDefaultCreds && user === "admin" && password === "admin") {
    warnedDefaultCreds = true;
    logger.warn(
      "ProxySQL client using default admin/admin credentials; configure PROXYSQL_USER and PROXYSQL_PASSWORD in production",
    );
  }
  return {
    host: process.env["PROXYSQL_HOST"] ?? "localhost",
    port: parseProxySqlPort(process.env["PROXYSQL_PORT"]),
    user,
    password,
  };
}

function isNetworkConnectionError(err: unknown): boolean {
  if (!isRecord(err)) return false;
  const code = err["code"];
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
    return true;
  }
  const msg = typeof err["message"] === "string" ? err["message"] : "";
  return (
    msg.includes("ECONNREFUSED") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ENOTFOUND")
  );
}

async function runProxyQueryOnHost(
  host: string,
  cfg: ProxySQLConfig,
  sql: string,
  params?: unknown[],
): Promise<Record<string, unknown>[]> {
  let connection;
  try {
    connection = await mysql.createConnection({
      host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
    });
    const [rows] =
      params !== undefined && params.length > 0
        ? await connection.query(sql, params)
        : await connection.query(sql);
    const validRows: Record<string, unknown>[] = [];
    if (Array.isArray(rows)) {
      for (const r of rows) {
        if (typeof r === "object" && r !== null) {
          validRows.push({ ...(isRecord(r) ? r : {}) });
        }
      }
    }
    return validRows;
  } finally {
    if (connection) {
      try {
        await connection.end();
      } catch {
        // Ignore connection teardown errors
      }
    }
  }
}

async function retryOnWslHost(
  cfg: ProxySQLConfig,
  sql: string,
  params: unknown[] | undefined,
  originalError: unknown,
): Promise<Record<string, unknown>[]> {
  const wslIp = await resolveWslHostIp();
  if (!wslIp) {
    throw originalError;
  }
  try {
    return await runProxyQueryOnHost(wslIp, cfg, sql, params);
  } catch (fallbackErr) {
    if (isNetworkConnectionError(fallbackErr)) {
      invalidateWslHostIpCache();
    }
    throw fallbackErr;
  }
}

export async function proxySQLQuery(
  sql: string,
  config?: ProxySQLConfig,
  params?: unknown[],
): Promise<Record<string, unknown>[]> {
  const cfg = config ?? getProxySQLConfig();

  try {
    return await runProxyQueryOnHost(cfg.host, cfg, sql, params);
  } catch (error) {
    const canTryWsl =
      process.platform === "win32" &&
      (cfg.host === "127.0.0.1" || cfg.host === "localhost") &&
      isNetworkConnectionError(error);
    if (!canTryWsl) {
      throw error;
    }
    return retryOnWslHost(cfg, sql, params, error);
  }
}

const SENSITIVE_VARIABLE_PATTERNS = [
  /password/i,
  /credentials/i,
  /secret/i,
  /token/i,
  /passphrase/i,
  /_key$/i,
];

export function redactSensitiveVariables(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((row) => {
    const varName =
      typeof row["variable_name"] === "string" ? row["variable_name"] : "";
    const isSensitive = SENSITIVE_VARIABLE_PATTERNS.some((p) =>
      p.test(varName),
    );
    if (isSensitive) {
      return { ...row, variable_value: "********" };
    }
    return row;
  });
}
