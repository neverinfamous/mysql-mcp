/**
 * MySQL Resource - Status
 */
import { getString } from "../../../utils/type-guards.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

const STATUS_CACHE_TTL_MS = 5_000;

interface CachedStatusEntry {
  expiresAt: number;
  data?: { status: Record<string, string> };
  inflight?: Promise<{ status: Record<string, string> }>;
}

const statusResourceCache = new WeakMap<MySQLAdapter, CachedStatusEntry>();

async function queryServerStatus(
  adapter: MySQLAdapter,
): Promise<{ status: Record<string, string> }> {
  const result = await adapter.executeReadQuery("SHOW GLOBAL STATUS");
  const status: Record<string, string> = {};
  for (const row of result.rows ?? []) {
    status[getString(row, "Variable_name")] = getString(row, "Value");
  }
  return Object.freeze({ status });
}

export function createStatusResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://status",
    name: "Server Status",
    title: "MySQL Server Status",
    description: "MySQL server status metrics",
    mimeType: "application/json",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.7,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      let entry = statusResourceCache.get(adapter);
      const now = Date.now();
      if (entry?.data !== undefined && now < entry.expiresAt) {
        return entry.data;
      }
      if (entry?.inflight !== undefined) {
        return entry.inflight;
      }
      if (!entry) {
        entry = { expiresAt: 0 };
        statusResourceCache.set(adapter, entry);
      }
      const activeEntry = entry;
      const inflight = queryServerStatus(adapter).then(
        (data) => {
          activeEntry.data = data;
          activeEntry.expiresAt = Date.now() + STATUS_CACHE_TTL_MS;
          delete activeEntry.inflight;
          return data;
        },
        (err: unknown) => {
          delete activeEntry.inflight;
          throw err;
        },
      );
      activeEntry.inflight = inflight;
      return inflight;
    },
  };
}
