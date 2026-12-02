import { isRecord } from "../../../../utils/type-guards.js";
import { ValidationError } from "../../../../types/index.js";
import { logger } from "../../../../utils/logger.js";
import mysql from "mysql2/promise";
import type { ProxySQLConfig } from "../../schemas/proxysql.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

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

let cachedWslIp: string | null | undefined;
let cachedWslIpAt = 0;
const WSL_IP_CACHE_TTL_MS = 60_000;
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

async function resolveWslHostIp(): Promise<string | null> {
  if (
    cachedWslIp !== undefined &&
    Date.now() - cachedWslIpAt < WSL_IP_CACHE_TTL_MS
  ) {
    return cachedWslIp;
  }
  try {
    const { stdout } = await execFileAsync("wsl", ["hostname", "-I"], {
      encoding: "utf8",
      timeout: 3000,
    });
    const ip = stdout.trim().split(/\s+/)[0] ?? "";
    cachedWslIp = /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null;
  } catch {
    cachedWslIp = null;
  }
  cachedWslIpAt = Date.now();
  return cachedWslIp;
}

async function runProxyQueryOnHost(
  host: string,
  cfg: ProxySQLConfig,
  sql: string,
): Promise<Record<string, unknown>[]> {
  let connection;
  try {
    connection = await mysql.createConnection({
      host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
    });
    const [rows] = await connection.query(sql);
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

export async function proxySQLQuery(
  sql: string,
  config?: ProxySQLConfig,
): Promise<Record<string, unknown>[]> {
  const cfg = config ?? getProxySQLConfig();

  try {
    return await runProxyQueryOnHost(cfg.host, cfg, sql);
  } catch (error) {
    const canTryWsl =
      process.platform === "win32" &&
      (cfg.host === "127.0.0.1" || cfg.host === "localhost") &&
      isNetworkConnectionError(error);
    if (!canTryWsl) {
      throw error;
    }

    const wslIp = await resolveWslHostIp();
    if (!wslIp) {
      throw error;
    }
    try {
      return await runProxyQueryOnHost(wslIp, cfg, sql);
    } catch (fallbackErr) {
      if (isNetworkConnectionError(fallbackErr)) {
        cachedWslIp = undefined;
        cachedWslIpAt = 0;
      }
      throw fallbackErr;
    }
  }
}

const SENSITIVE_VARIABLE_PATTERNS = [/password/i, /credentials/i];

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
