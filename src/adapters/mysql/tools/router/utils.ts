import https from "node:https";
import http from "node:http";
import type { RouterConfig, ErrorResponse } from "../../../../types/index.js";
import { MySQLMcpError, ValidationError } from "../../../../types/modules/errors.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { invalidateWslHostIpCache, resolveWslHostIp } from "../../../../utils/wsl-host.js";

const MAX_ROUTER_RESPONSE_BYTES = 5 * 1024 * 1024;
let httpKeepAliveAgent: http.Agent | undefined;
let httpsSecureAgent: https.Agent | undefined;
let httpsInsecureAgent: https.Agent | undefined;

function getRouterHttpAgent(
  isHttps: boolean,
  insecure: boolean,
): http.Agent | https.Agent | undefined {
  if (isHttps) {
    if (typeof https.Agent !== "function") return undefined;
    const rejectUnauthorized = !insecure;
    if (insecure) {
      httpsInsecureAgent ??= new https.Agent({
        keepAlive: true,
        maxSockets: 8,
        rejectUnauthorized,
      });
      return httpsInsecureAgent;
    }
    httpsSecureAgent ??= new https.Agent({
      keepAlive: true,
      maxSockets: 8,
      rejectUnauthorized,
    });
    return httpsSecureAgent;
  }
  if (typeof http.Agent !== "function") return undefined;
  httpKeepAliveAgent ??= new http.Agent({ keepAlive: true, maxSockets: 8 });
  return httpKeepAliveAgent;
}
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

export type SafeRouterResult<T> =
  | { success: true; data: T }
  | { success: false; response: ErrorResponse };

export function getRouterConfig(): RouterConfig {
  return {
    url: process.env["MYSQL_ROUTER_URL"] ?? "https://localhost:8443",
    username: process.env["MYSQL_ROUTER_USER"] ?? "",
    password: process.env["MYSQL_ROUTER_PASSWORD"] ?? "",
    insecure: process.env["MYSQL_ROUTER_INSECURE"] === "true",
    apiVersion: process.env["MYSQL_ROUTER_API_VERSION"] ?? "/api/20190715",
  };
}

/** Validate a Router path segment against traversal, slashes, null bytes, or encoded slashes. */
export function validateRouterSegment(value: string, label: string): void {
  if (!value || value.trim().length === 0) {
    throw new ValidationError(`${label} must be a non-empty string`);
  }
  const lower = value.toLowerCase();
  if (
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\x00") ||
    lower.includes("%2f") ||
    lower.includes("%5c")
  ) {
    throw new ValidationError(
      `Invalid ${label}: path traversal or separator characters are not allowed`,
    );
  }
}

function redactRouterUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username !== "" || parsed.password !== "") {
      return parsed.origin;
    }
    return rawUrl;
  } catch {
    return rawUrl.replace(/\/\/[^/@\s]+@/, "//***@");
  }
}

function formatRouterErrorDetail(
  errorCode: string | undefined,
  rawMessage: string,
  url: string,
  hostname: string,
): string {
  const safeUrl = redactRouterUrl(url);
  if (errorCode === "ECONNREFUSED" || rawMessage.includes("ECONNREFUSED")) {
    return `Connection refused - MySQL Router REST API is not reachable at ${safeUrl}`;
  }
  if (errorCode === "ETIMEDOUT" || errorCode === "ESOCKETTIMEDOUT" || rawMessage.includes("ETIMEDOUT")) {
    return `Connection timed out - MySQL Router REST API at ${safeUrl} is not responding`;
  }
  if (errorCode === "ENOTFOUND" || rawMessage.includes("ENOTFOUND")) {
    return `Host not found - cannot resolve ${hostname}`;
  }
  if (errorCode === "ECONNRESET" || rawMessage.includes("ECONNRESET")) {
    return `Connection reset - MySQL Router REST API at ${safeUrl} forcefully closed the connection`;
  }
  if (
    errorCode === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    errorCode === "CERT_HAS_EXPIRED" ||
    errorCode === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    rawMessage.includes("self-signed") ||
    rawMessage.includes("certificate")
  ) {
    return `TLS certificate error: ${rawMessage}. Set MYSQL_ROUTER_INSECURE=true for self-signed certificates`;
  }
  return rawMessage;
}

function formatRouterNetworkError(
  error: Error,
  url: string,
  hostname: string,
): Error {
  const errorCode =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  const message = formatRouterErrorDetail(errorCode, error.message, url, hostname);
  const wrapped = new Error(`Router API request failed: ${message}`);
  Object.assign(wrapped, { isNetworkError: errorCode ? NETWORK_ERROR_CODES.has(errorCode) : true });
  return wrapped;
}

function parseRouterHttpResponse(
  statusCode: number,
  statusMessage: string | undefined,
  data: string,
): unknown {
  if (statusCode >= 200 && statusCode < 300) {
    try {
      return JSON.parse(data);
    } catch {
      throw new Error(`Invalid JSON response: ${data.substring(0, 200)}`);
    }
  }
  let errorDetail = "";
  let parsedData: unknown;
  try {
    if (data) {
      parsedData = JSON.parse(data);
      errorDetail = JSON.stringify(parsedData);
    }
  } catch {
    errorDetail = data.substring(0, 100);
  }
  const err = new Error(
    `Router API error: ${statusCode} ${statusMessage ?? "Unknown"}${errorDetail ? ` - ${errorDetail}` : ""}`,
  );
  Object.assign(err, { statusCode, ...(parsedData !== undefined ? { responseData: parsedData } : {}) });
  throw err;
}

function buildRouterRequestOptions(
  baseUrl: string,
  apiPath: string,
  cfg: RouterConfig,
): { parsedUrl: URL; requestOptions: https.RequestOptions } {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const rawApiVersion = cfg.apiVersion ?? "/api/20190715";
  const apiVersion = rawApiVersion.startsWith("/") ? rawApiVersion : `/${rawApiVersion}`;
  const parsedUrl = new URL(`${normalizedBase}${apiVersion}${apiPath}`);
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Unsupported Router protocol: ${parsedUrl.protocol}`);
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (cfg.username && cfg.password) {
    const auth = Buffer.from(`${cfg.username}:${cfg.password}`).toString("base64");
    headers["Authorization"] = `Basic ${auth}`;
  }

  const insecure = cfg.insecure ?? false;
  const agent = getRouterHttpAgent(parsedUrl.protocol === "https:", insecure);
  const requestOptions: https.RequestOptions = {
    hostname: parsedUrl.hostname,
    ...(parsedUrl.port ? { port: Number(parsedUrl.port) } : {}),
    path: `${parsedUrl.pathname}${parsedUrl.search}`,
    method: "GET",
    headers,
    timeout: 10000,
    ...(agent !== undefined ? { agent } : {}),
    ...(parsedUrl.protocol === "https:" ? { rejectUnauthorized: !insecure } : {}),
  };
  return { parsedUrl, requestOptions };
}

function executeRouterRequest(
  baseUrl: string,
  apiPath: string,
  cfg: RouterConfig,
): Promise<unknown> {
  const { parsedUrl, requestOptions } = buildRouterRequestOptions(baseUrl, apiPath, cfg);

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const client = parsedUrl.protocol === "https:" ? https : http;
    const req = client.request(requestOptions, (res) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > MAX_ROUTER_RESPONSE_BYTES) {
          req.destroy();
          res.destroy();
          fail(new Error(`Router API response exceeded ${MAX_ROUTER_RESPONSE_BYTES} bytes limit`));
          return;
        }
        chunks.push(buf);
      });

      res.on("error", (err) => fail(formatRouterNetworkError(err, baseUrl, parsedUrl.hostname)));
      res.on("end", () => {
        if (settled) return;
        settled = true;
        const data = Buffer.concat(chunks).toString("utf8");
        try {
          resolve(parseRouterHttpResponse(res.statusCode ?? 0, res.statusMessage, data));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    });

    req.on("error", (err) => fail(formatRouterNetworkError(err, baseUrl, parsedUrl.hostname)));
    req.on("timeout", () => {
      req.destroy();
      const timeoutErr = new Error(
        `Router API request timed out after 10 seconds - MySQL Router at ${redactRouterUrl(baseUrl)} is not responding`,
      );
      Object.assign(timeoutErr, { isNetworkError: true });
      fail(timeoutErr);
    });
    req.end();
  });
}

const resolvedRouterBaseUrlCache = new Map<string, string>();

async function retryOnWslHost(
  parsedUrl: URL,
  baseUrl: string,
  path: string,
  cfg: RouterConfig,
  originalError: unknown,
): Promise<unknown> {
  const wslIp = await resolveWslHostIp();
  if (!wslIp) {
    throw originalError;
  }

  parsedUrl.hostname = wslIp;
  const fallbackUrl = parsedUrl.toString().replace(/\/$/, "");
  try {
    const res = await executeRouterRequest(fallbackUrl, path, cfg);
    resolvedRouterBaseUrlCache.set(baseUrl, fallbackUrl);
    return res;
  } catch (fallbackErr) {
    if (
      fallbackErr !== null &&
      typeof fallbackErr === "object" &&
      "isNetworkError" in fallbackErr &&
      fallbackErr.isNetworkError === true
    ) {
      resolvedRouterBaseUrlCache.delete(baseUrl);
      invalidateWslHostIpCache();
    }
    throw fallbackErr;
  }
}

export async function routerFetch(
  path: string,
  config?: RouterConfig,
): Promise<unknown> {
  const cfg = config ?? getRouterConfig();
  const baseUrl = cfg.url ?? "https://localhost:8443";
  const cachedUrl = resolvedRouterBaseUrlCache.get(baseUrl);
  if (cachedUrl !== undefined) {
    try {
      return await executeRouterRequest(cachedUrl, path, cfg);
    } catch (cachedErr) {
      const isNetwork =
        cachedErr !== null &&
        typeof cachedErr === "object" &&
        "isNetworkError" in cachedErr &&
        cachedErr.isNetworkError === true;
      if (!isNetwork) throw cachedErr;
      resolvedRouterBaseUrlCache.delete(baseUrl);
      invalidateWslHostIpCache();
    }
  }

  try {
    return await executeRouterRequest(baseUrl, path, cfg);
  } catch (error) {
    const isNetwork =
      error !== null &&
      typeof error === "object" &&
      "isNetworkError" in error &&
      error.isNetworkError === true;
    const parsedUrl = new URL(baseUrl);
    const isLocalhost =
      process.platform === "win32" &&
      (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost");
    if (!isNetwork || !isLocalhost) {
      throw error;
    }
    return retryOnWslHost(parsedUrl, baseUrl, path, cfg, error);
  }
}

function safeDecodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export async function safeRouterFetch(path: string): Promise<SafeRouterResult<unknown>> {
  try {
    const data = await routerFetch(path);
    return { success: true, data };
  } catch (error) {
    const statusCode =
      error !== null && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;
    const responseData =
      error !== null && typeof error === "object" && "responseData" in error
        ? error.responseData
        : undefined;

    if (statusCode === 404) {
      let msg = "Resource not found";
      const matchRoute = /^\/routes\/([^/]+)/.exec(path);
      const route = matchRoute?.[1];
      if (route) msg = `Route '${safeDecodeSegment(route)}' not found`;
      
      const matchPool = /^\/connection_pool\/([^/]+)/.exec(path);
      const pool = matchPool?.[1];
      if (pool) msg = `Connection pool '${safeDecodeSegment(pool)}' not found`;

      const matchMetadata = /^\/metadata\/([^/]+)/.exec(path);
      const metadata = matchMetadata?.[1];
      if (metadata) msg = `Metadata cache '${safeDecodeSegment(metadata)}' not found`;

      return {
        success: false,
        response: formatHandlerErrorResponse(
          new MySQLMcpError(msg, "NOT_FOUND_ERROR", "resource")
        ),
      };
    }

    if (statusCode === 401) {
      return {
        success: false,
        response: formatHandlerErrorResponse(
          new MySQLMcpError(
            "Router API authentication failed. Verify MYSQL_ROUTER_USER and MYSQL_ROUTER_PASSWORD.",
            "AUTHENTICATION_ERROR",
            "authentication",
            { suggestion: "Set correct credentials for the MySQL Router REST API." }
          )
        ),
      };
    }

    // [BOUNDARY]: MySQL Router /routes/{name}/health returns HTTP 500 with { isAlive: false } for unhealthy routes.
    if (
      statusCode === 500 &&
      responseData !== undefined &&
      responseData !== null &&
      typeof responseData === "object" &&
      typeof Reflect.get(responseData, "isAlive") === "boolean"
    ) {
      return { success: true, data: responseData };
    }

    return {
      success: false,
      response: formatHandlerErrorResponse(error),
    };
  }
}

/**
 * [SIDE-EFFECT] Destroy cached HTTP/HTTPS keep-alive agents for MySQL Router on adapter shutdown.
 */
export function destroyRouterAgents(): void {
  httpKeepAliveAgent?.destroy();
  httpKeepAliveAgent = undefined;
  httpsSecureAgent?.destroy();
  httpsSecureAgent = undefined;
  httpsInsecureAgent?.destroy();
  httpsInsecureAgent = undefined;
}
