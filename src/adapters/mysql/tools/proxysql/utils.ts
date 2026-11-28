import { isRecord } from "../../../../utils/type-guards.js";
import mysql from "mysql2/promise";
import type { ProxySQLConfig } from "../../schemas/proxysql.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const LIKE_SAFE_RE = /^[a-zA-Z0-9_%\-. *]+$/;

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

function parseProxySqlPort(raw: string | undefined): number {
  if (!raw) return 6032;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 6032;
}

export function getProxySQLConfig(): ProxySQLConfig {
  return {
    host: process.env["PROXYSQL_HOST"] ?? "localhost",
    port: parseProxySqlPort(process.env["PROXYSQL_PORT"]),
    user: process.env["PROXYSQL_USER"] ?? "admin",
    password: process.env["PROXYSQL_PASSWORD"] ?? "admin",
  };
}

function isNetworkConnectionError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (typeof e.code === "string" && NETWORK_ERROR_CODES.has(e.code)) {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message : "";
  return (
    msg.includes("ECONNREFUSED") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("ECONNRESET") ||
    msg.includes("ENOTFOUND")
  );
}

async function resolveWslHostIp(): Promise<string | null> {
  if (cachedWslIp !== undefined) return cachedWslIp;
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
    return await runProxyQueryOnHost(wslIp, cfg, sql);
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
