/**
 * MySQL Resource - Capabilities
 *
 * Provides server version, available features, and tool categories.
 */
import { getString } from "../../../utils/type-guards.js";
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

interface CachedServerCapabilities {
  version: string;
  features: {
    json: boolean;
    fulltext: boolean;
    partitioning: boolean;
    replication: boolean;
    gtid: boolean;
  };
}

const serverCapabilitiesCache = new WeakMap<
  MySQLAdapter,
  CachedServerCapabilities
>();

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
    annotations: {
      audience: ["user", "assistant"],
      priority: 0.9,
    },
    handler: async (_uri: string, _context: RequestContext) => {
      let server = adapter.isConnected()
        ? serverCapabilitiesCache.get(adapter)
        : undefined;

      if (!server) {
        // Get server version
        const versionResult = await adapter.executeReadQuery(
          "SELECT VERSION() as version",
        );
        const versionRow = versionResult.rows?.[0];
        const version = versionRow
          ? getString(versionRow, "version", "unknown")
          : "unknown";

        // Parse major version for feature detection (handles 8.x, 9.x, 10.x+)
        const majorVersion = parseInt(version.split(".")[0] ?? "0", 10) || 0;

        server = {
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
        };

        if (adapter.isConnected() && version !== "unknown") {
          serverCapabilitiesCache.set(adapter, server);
        }
      }

      return {
        server,
        toolCategoryCount: CACHED_TOOL_GROUPS.length,
        metaGroupCount: CACHED_META_GROUPS.length,
        toolGroups: CACHED_TOOL_GROUPS,
        metaGroups: CACHED_META_GROUPS,
      };
    },
  };
}
