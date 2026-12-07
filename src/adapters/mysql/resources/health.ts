/**
 * MySQL Resource - Health
 *
 * Comprehensive database health status including connection pool,
 * thread activity, and InnoDB status.
 */
import { getString, toFiniteNumber } from "../../../utils/type-guards.js";
import type { MySQLAdapter } from "../mysql-adapter/index.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";

const HEALTH_STATUS_SQL = `
  SHOW GLOBAL STATUS WHERE Variable_name IN (
    'Uptime', 'Threads_connected', 'Threads_running',
    'Max_used_connections', 'Connections', 'Aborted_connects',
    'Slow_queries', 'Questions', 'Com_select', 'Com_insert',
    'Com_update', 'Com_delete', 'Innodb_buffer_pool_read_requests',
    'Innodb_buffer_pool_reads', 'Table_locks_waited', 'Table_locks_immediate'
  )
`;

function statusInt(status: Record<string, string>, key: string): number {
  return toFiniteNumber(status[key]) ?? 0;
}

function buildHealthResponse(
  status: Record<string, string>,
  maxConnections: number,
  poolStats: unknown,
): Record<string, unknown> {
  const threadsConnected = statusInt(status, "Threads_connected");
  const connectionUsagePercent =
    maxConnections > 0 ? Math.round((threadsConnected / maxConnections) * 100) : 0;

  const bufferPoolRequests = statusInt(status, "Innodb_buffer_pool_read_requests");
  const bufferPoolReads = statusInt(status, "Innodb_buffer_pool_reads");
  const bufferPoolHitRatio =
    bufferPoolRequests > 0
      ? Math.round(
          ((bufferPoolRequests - bufferPoolReads) / bufferPoolRequests) *
            100 *
            100,
        ) / 100
      : 100;

  const tableLockWaited = statusInt(status, "Table_locks_waited");
  const tableLockImmediate = statusInt(status, "Table_locks_immediate");
  const tableLockContention =
    tableLockWaited + tableLockImmediate > 0
      ? Math.round(
          (tableLockWaited / (tableLockWaited + tableLockImmediate)) *
            100 *
            100,
        ) / 100
      : 0;

  return {
    status: "healthy",
    uptime_seconds: statusInt(status, "Uptime"),
    connections: {
      current: threadsConnected,
      running: statusInt(status, "Threads_running"),
      max_used: statusInt(status, "Max_used_connections"),
      max_allowed: maxConnections,
      usage_percent: connectionUsagePercent,
    },
    performance: {
      questions: statusInt(status, "Questions"),
      slow_queries: statusInt(status, "Slow_queries"),
      buffer_pool_hit_ratio: bufferPoolHitRatio,
      table_lock_contention_percent: tableLockContention,
    },
    queries: {
      select: statusInt(status, "Com_select"),
      insert: statusInt(status, "Com_insert"),
      update: statusInt(status, "Com_update"),
      delete: statusInt(status, "Com_delete"),
    },
    pool: poolStats ?? null,
  };
}

const HEALTH_CACHE_TTL_MS = 10_000;
const MAX_CONN_CACHE_TTL_MS = 60_000;

interface HealthCacheEntry {
  expiresAt: number;
  data?: Record<string, unknown>;
  inflight?: Promise<Record<string, unknown>> | undefined;
  maxConnExpiresAt: number;
  maxConnections?: number;
}

const healthResourceCache = new WeakMap<MySQLAdapter, HealthCacheEntry>();

async function queryHealthResource(
  adapter: MySQLAdapter,
  entry: HealthCacheEntry,
): Promise<Record<string, unknown>> {
  const now = Date.now();
  const hasWarmMaxConn =
    entry.maxConnections !== undefined && now < entry.maxConnExpiresAt;

  const statusPromise = adapter.executeReadQuery(HEALTH_STATUS_SQL);
  const maxConnPromise = hasWarmMaxConn
    ? Promise.resolve(null)
    : adapter.executeReadQuery("SHOW GLOBAL VARIABLES LIKE 'max_connections'");

  const [statusResult, maxConnResult] = await Promise.all([
    statusPromise,
    maxConnPromise,
  ]);

  const status: Record<string, string> = {};
  for (const row of statusResult.rows ?? []) {
    status[getString(row, "Variable_name")] = getString(row, "Value");
  }

  let maxConnections = entry.maxConnections ?? 151;
  if (maxConnResult !== null) {
    const maxRow = maxConnResult.rows?.[0];
    maxConnections = toFiniteNumber(maxRow?.["Value"]) ?? 151;
    entry.maxConnections = maxConnections;
    entry.maxConnExpiresAt = Date.now() + MAX_CONN_CACHE_TTL_MS;
  }

  const pool = adapter.getPool();
  const poolStats = pool?.getStats();

  return buildHealthResponse(status, maxConnections, poolStats);
}

async function handleHealthResource(
  adapter: MySQLAdapter,
): Promise<Record<string, unknown>> {
  let entry = healthResourceCache.get(adapter);
  const now = Date.now();
  if (entry?.data !== undefined && now < entry.expiresAt) {
    return entry.data;
  }
  if (entry?.inflight !== undefined) {
    return entry.inflight;
  }
  if (!entry) {
    entry = { expiresAt: 0, maxConnExpiresAt: 0 };
    healthResourceCache.set(adapter, entry);
  }
  const activeEntry = entry;
  const inflight = queryHealthResource(adapter, activeEntry).then(
    (data) => {
      const frozen = Object.freeze(data);
      activeEntry.data = frozen;
      activeEntry.expiresAt = Date.now() + HEALTH_CACHE_TTL_MS;
      activeEntry.inflight = undefined;
      return frozen;
    },
    (err: unknown) => {
      activeEntry.inflight = undefined;
      throw err;
    },
  );
  activeEntry.inflight = inflight;
  return inflight;
}

export function createHealthResource(
  adapter: MySQLAdapter,
): ResourceDefinition {
  return {
    uri: "mysql://health",
    name: "Database Health",
    title: "MySQL Database Health",
    description: "Comprehensive database health status",
    mimeType: "application/json",
    ttlMs: 10000,
    cacheScope: "private",
    annotations: {
      audience: ["user", "assistant"],
      priority: 1.0,
    },
    handler: (_uri: string, _context: RequestContext) =>
      handleHealthResource(adapter),
  };
}
