/**
 * MySQL Resource - Capabilities
 *
 * Provides server version, available features, and tool categories.
 */
import { getString } from "../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../utils/log-sanitizer.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import {
  getMetaGroupInfo,
  getToolGroupInfo,
} from "../../../filtering/tool-filter.js";

const CACHED_TOOL_GROUPS = getToolGroupInfo();
const CACHED_META_GROUPS = getMetaGroupInfo();

interface CapabilitiesPayload {
  server: {
    version: string;
    features: {
      json: boolean;
      fulltext: boolean;
      partitioning: boolean;
      replication: boolean;
      gtid: boolean;
    };
  };
  toolCategoryCount: number;
  metaGroupCount: number;
  toolGroups: typeof CACHED_TOOL_GROUPS;
  metaGroups: typeof CACHED_META_GROUPS;
}

interface CachedCapabilitiesEntry {
  data?: CapabilitiesPayload;
  inflight?: Promise<CapabilitiesPayload> | undefined;
}

const capabilitiesCache = new WeakMap<MySQLAdapter, CachedCapabilitiesEntry>();

async function queryCapabilitiesPayload(
  adapter: MySQLAdapter,
): Promise<CapabilitiesPayload> {
  const versionResult = await adapter.executeReadQuery(
    "SELECT VERSION() as version",
  );
  const versionRow = versionResult.rows?.[0];
  const version = versionRow
    ? sanitizeLogText(getString(versionRow, "version", "unknown"))
    : "unknown";
  const majorVersion = parseInt(version.split(".")[0] ?? "0", 10) || 0;

  return Object.freeze({
    server: {
      version,
      features: {
        json: majorVersion >= 8 || version.startsWith("5.7"),
        fulltext: true,
        partitioning: true,
        replication: true,
        gtid:
          majorVersion >= 8 ||
          version.startsWith("5.6") ||
          version.startsWith("5.7"),
      },
    },
    toolCategoryCount: CACHED_TOOL_GROUPS.length,
    metaGroupCount: CACHED_META_GROUPS.length,
    toolGroups: CACHED_TOOL_GROUPS,
    metaGroups: CACHED_META_GROUPS,
  });
}

export function createCapabilitiesResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://capabilities",
    name: "Server Capabilities",
    title: "MySQL Server Capabilities",
    description:
      "MySQL server version, extensions, and available tool categories",
    mimeType: "application/json",
    ttlMs: 300_000,
    cacheScope: "private",
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.9,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      const canCache = adapter.isConnected();
      let entry = canCache ? capabilitiesCache.get(adapter) : undefined;
      if (entry?.data !== undefined) {
        return entry.data;
      }
      if (entry?.inflight !== undefined) {
        return entry.inflight;
      }
      if (!canCache) {
        return queryCapabilitiesPayload(adapter);
      }
      if (!entry) {
        entry = {};
        capabilitiesCache.set(adapter, entry);
      }
      const activeEntry = entry;
      const inflight = queryCapabilitiesPayload(adapter).then(
        (payload) => {
          if (payload.server.version !== "unknown" && adapter.isConnected()) {
            activeEntry.data = payload;
          }
          activeEntry.inflight = undefined;
          return payload;
        },
        (err: unknown) => {
          activeEntry.inflight = undefined;
          throw err;
        },
      );
      activeEntry.inflight = inflight;
      return inflight;
    },
  };
}
