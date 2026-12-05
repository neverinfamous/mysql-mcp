import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const WSL_IP_CACHE_TTL_MS = 60_000;

let cachedWslIp: string | null | undefined;
let cachedWslIpAt = 0;
let pendingResolvePromise: Promise<string | null> | null = null;

/**
 * Invalidate the cached WSL2 host IPv4 address after a network fallback error.
 */
export function invalidateWslHostIpCache(): void {
  cachedWslIp = undefined;
  cachedWslIpAt = 0;
}

/**
 * Resolve and cache the WSL2 host IPv4 address for Windows fallback connections.
 */
export function resolveWslHostIp(): Promise<string | null> {
  if (
    cachedWslIp !== undefined &&
    Date.now() - cachedWslIpAt < WSL_IP_CACHE_TTL_MS
  ) {
    return Promise.resolve(cachedWslIp);
  }
  if (pendingResolvePromise !== null) {
    return pendingResolvePromise;
  }
  pendingResolvePromise = (async () => {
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
  })().finally(() => {
    pendingResolvePromise = null;
  });
  return pendingResolvePromise;
}
