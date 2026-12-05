import type { HttpTransportConfig } from "../types.js";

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
