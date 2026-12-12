import { isRecord } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import mysql from "mysql2/promise";
import type { ProxySQLConfig } from "../../schemas/proxysql.js";
import { invalidateWslHostIpCache, resolveWslHostIp } from "../../../../utils/wsl-host.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";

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

const proxyPoolCache = new Map<string, mysql.Pool>();
const resolvedProxyHostCache = new Map<string, string>();

function getProxyPool(host: string, cfg: ProxySQLConfig): mysql.Pool {
  const key = `${host}:${String(cfg.port)}:${cfg.user}`;
  let pool = proxyPoolCache.get(key);
  if (!pool) {
    pool = mysql.createPool({
      host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      connectionLimit: 4,
      waitForConnections: true,
      enableKeepAlive: true,
    });
    proxyPoolCache.set(key, pool);
  }
  return pool;
}

function invalidateProxyPool(host: string, cfg: ProxySQLConfig): void {
  const key = `${host}:${String(cfg.port)}:${cfg.user}`;
  const pool = proxyPoolCache.get(key);
  if (pool) {
    proxyPoolCache.delete(key);
    void pool.end().catch(() => undefined);
  }
}

function extractProxyRows(rows: unknown): Record<string, unknown>[] {
  if (!Array.isArray(rows)) return [];
  const validRows: Record<string, unknown>[] = [];
  for (const r of rows) {
    if (typeof r === "object" && r !== null) {
      validRows.push({ ...(isRecord(r) ? r : {}) });
    }
  }
  return validRows;
}

async function runProxyQueryOnHost(
  host: string,
  cfg: ProxySQLConfig,
  sql: string,
  params?: unknown[],
): Promise<Record<string, unknown>[]> {
  if (typeof mysql.createPool === "function") {
    const pool = getProxyPool(host, cfg);
    try {
      const [rows] =
        params !== undefined && params.length > 0
          ? await pool.query(sql, params)
          : await pool.query(sql);
      return extractProxyRows(rows);
    } catch (err) {
      if (isNetworkConnectionError(err)) {
        invalidateProxyPool(host, cfg);
      }
      throw err;
    }
  }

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
    return extractProxyRows(rows);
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
  const cacheKey = `${cfg.host}:${String(cfg.port)}`;
  try {
    const rows = await runProxyQueryOnHost(wslIp, cfg, sql, params);
    resolvedProxyHostCache.set(cacheKey, wslIp);
    return rows;
  } catch (fallbackErr) {
    if (isNetworkConnectionError(fallbackErr)) {
      resolvedProxyHostCache.delete(cacheKey);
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
  const cacheKey = `${cfg.host}:${String(cfg.port)}`;
  const effectiveHost = resolvedProxyHostCache.get(cacheKey) ?? cfg.host;

  try {
    return await runProxyQueryOnHost(effectiveHost, cfg, sql, params);
  } catch (error) {
    // [SIDE-EFFECT]: Co-evict resolvedProxyHostCache and WSL host IP cache on network failure so stale WSL2 NAT IPs are not reused.
    if (effectiveHost !== cfg.host && isNetworkConnectionError(error)) {
      resolvedProxyHostCache.delete(cacheKey);
      invalidateWslHostIpCache();
    }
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
  /passwd/i,
  /pwd/i,
  /credential/i,
  /secret/i,
  /token/i,
  /passphrase/i,
  /private[_-]?key/i,
  /api[_-]?key/i,
  /secret[_-]?key/i,
  /signing[_-]?key/i,
  /master[_-]?key/i,
  /_key$/i,
];

export function redactSensitiveVariables(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((row) => {
    const rawName =
      typeof row["variable_name"] === "string" ? row["variable_name"] : "";
    const safeName = sanitizeLogText(rawName);
    const isSensitive = SENSITIVE_VARIABLE_PATTERNS.some((p) =>
      p.test(rawName),
    );
    if (isSensitive) {
      return { ...row, variable_name: safeName, variable_value: "********" };
    }
    const rawVal = row["variable_value"];
    return {
      ...row,
      ...(typeof row["variable_name"] === "string" ? { variable_name: safeName } : {}),
      ...(typeof rawVal === "string" ? { variable_value: sanitizeLogText(rawVal) } : {}),
    };
  });
}

/**
 * [SIDE-EFFECT] Close all cached ProxySQL connection pools and clear host cache on adapter shutdown.
 */
export async function closeProxyPools(): Promise<void> {
  const pools = [...proxyPoolCache.values()];
  proxyPoolCache.clear();
  resolvedProxyHostCache.clear();
  if (pools.length > 0) {
    await Promise.allSettled(pools.map((p) => p.end()));
  }
}
