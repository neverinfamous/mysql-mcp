import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { isLoopbackHost } from "../../../auth/ip-cidr.js";
import type { HttpTransportConfig } from "../types.js";

/**
 * [BOUNDARY]: Fail-closed guard against exposing unauthenticated HTTP or
 * Prometheus metrics endpoints on non-loopback interfaces unless explicitly opted in.
 */
export function assertHttpBindIsSafe(
  host: string,
  hasAuth: boolean,
  allowUnauthenticated: boolean = process.env[
    "MCP_ALLOW_UNAUTHENTICATED_HTTP"
  ] === "true" || process.env["MCP_ALLOW_UNAUTHENTICATED_HTTP"] === "1",
): void {
  if (!isLoopbackHost(host) && !hasAuth && !allowUnauthenticated) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `Refusing to bind unauthenticated HTTP server to non-loopback host "${host}". Configure --auth-token / --oauth-enabled, bind to 127.0.0.1, or set MCP_ALLOW_UNAUTHENTICATED_HTTP=1 to override.`,
    );
  }
}

/**
 * Build host header allowlist for DNS-rebinding protection.
 */
export function buildAllowedHosts(config: HttpTransportConfig): string[] {
  if (config.allowedHosts !== undefined) {
    return Array.from(new Set(config.allowedHosts));
  }
  const hosts = ["localhost", "127.0.0.1", "[::1]"];
  if (
    config.host !== undefined &&
    config.host !== "" &&
    config.host !== "0.0.0.0" &&
    config.host !== "::" &&
    !hosts.includes(config.host)
  ) {
    hosts.push(config.host);
  }
  const envHosts = process.env["ALLOWED_HOSTS"];
  if (envHosts !== undefined && envHosts.trim() !== "") {
    for (const raw of envHosts.split(",")) {
      const trimmed = raw.trim();
      if (trimmed !== "" && !hosts.includes(trimmed)) {
        hosts.push(trimmed);
      }
    }
  }
  return hosts;
}

const SIMPLE_PATHNAME_RE = /^\/[^\s\\?#]*$/;

export function extractRequestPathname(
  rawUrl: string | undefined,
  hostHeader: string | undefined,
): string | null {
  const pathStr = rawUrl ?? "/";
  if (pathStr.startsWith("/") && !pathStr.startsWith("//")) {
    const qIdx = pathStr.indexOf("?");
    const hIdx = pathStr.indexOf("#");
    const cutIdx =
      qIdx === -1 ? hIdx : hIdx === -1 ? qIdx : Math.min(qIdx, hIdx);
    const candidate = cutIdx === -1 ? pathStr : pathStr.slice(0, cutIdx);
    if (SIMPLE_PATHNAME_RE.test(candidate)) {
      return candidate;
    }
  }
  try {
    return new URL(pathStr, `http://${hostHeader ?? "localhost"}`).pathname;
  } catch {
    return null;
  }
}
