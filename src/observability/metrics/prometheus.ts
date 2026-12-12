/**
 * mysql-mcp — Prometheus Text Format Generator
 *
 * Pure formatting helpers that serialize the combined live/historical metrics
 * state into Prometheus exposition format with proper label escaping.
 */

import type { ToolMetric, ResourceMetric, CacheMetric, RedisMetric } from "./models.js";
import type { MetricSummary, PoolStats, ResourceMetricSummary } from "./types.js";

interface PrecomputedToolEntry {
  safeName: string;
  summary: MetricSummary;
  errorCategories: Record<string, number>;
}

interface PrecomputedResourceEntry {
  safeUri: string;
  summary: ResourceMetricSummary;
}

const MAX_PROM_LABEL_CACHE = 2000;
const PROM_LABEL_CACHE = new Map<string, string>();
const GET_ACTIVE_REQUESTS: unknown = Reflect.get(process, "_getActiveRequests");
const GET_ACTIVE_HANDLES: unknown = Reflect.get(process, "_getActiveHandles");

/**
 * Escape a Prometheus label value per the OpenMetrics / Prometheus text format specification.
 */
export function escapePromLabel(value: string): string {
  if (
    !value.includes("\\") &&
    !value.includes("\n") &&
    !value.includes("\r") &&
    !value.includes('"')
  ) {
    return value;
  }

  const cached = PROM_LABEL_CACHE.get(value);
  if (cached !== undefined) {
    PROM_LABEL_CACHE.delete(value);
    PROM_LABEL_CACHE.set(value, cached);
    return cached;
  }

  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n|\r/g, "\\n")
    .replace(/"/g, '\\"');

  if (PROM_LABEL_CACHE.size >= MAX_PROM_LABEL_CACHE) {
    const oldest = PROM_LABEL_CACHE.keys().next().value;
    if (oldest !== undefined) PROM_LABEL_CACHE.delete(oldest);
  }
  PROM_LABEL_CACHE.set(value, escaped);
  return escaped;
}

function appendToolMetrics(
  lines: string[],
  entries: readonly PrecomputedToolEntry[],
): void {
  lines.push("# HELP mysql_mcp_tool_calls_total Total tool calls");
  lines.push("# TYPE mysql_mcp_tool_calls_total counter");
  for (const { safeName, summary } of entries) {
    lines.push(
      `mysql_mcp_tool_calls_total{tool="${safeName}"} ${summary.calls}`,
    );
  }

  lines.push("# HELP mysql_mcp_tool_errors_total Total tool errors");
  lines.push("# TYPE mysql_mcp_tool_errors_total counter");
  for (const { safeName, summary } of entries) {
    for (const [errorType, count] of Object.entries(summary.errors)) {
      lines.push(
        `mysql_mcp_tool_errors_total{tool="${safeName}",error_type="${escapePromLabel(errorType)}"} ${count}`,
      );
    }
  }

  lines.push(
    "# HELP mysql_mcp_tool_errors_by_category_total Tool errors by category",
  );
  lines.push("# TYPE mysql_mcp_tool_errors_by_category_total counter");
  for (const { safeName, errorCategories } of entries) {
    for (const [category, count] of Object.entries(errorCategories)) {
      lines.push(
        `mysql_mcp_tool_errors_by_category_total{tool="${safeName}",category="${escapePromLabel(category)}"} ${count}`,
      );
    }
  }

  lines.push(
    "# HELP gen_ai_usage_prompt_tokens_total Total tokens estimated",
  );
  lines.push("# TYPE gen_ai_usage_prompt_tokens_total counter");
  for (const { safeName, summary } of entries) {
    lines.push(
      `gen_ai_usage_prompt_tokens_total{tool="${safeName}"} ${summary.tokens}`,
    );
  }

  lines.push(
    "# HELP gen_ai_usage_completion_tokens_total Total completion tokens estimated",
  );
  lines.push("# TYPE gen_ai_usage_completion_tokens_total counter");
  for (const { safeName, summary } of entries) {
    lines.push(
      `gen_ai_usage_completion_tokens_total{tool="${safeName}"} ${summary.completionTokens}`,
    );
  }
}

function appendLatencyAndTokenRateMetrics(
  lines: string[],
  entries: readonly PrecomputedToolEntry[],
): void {
  lines.push("# HELP mysql_mcp_tool_latency_ms_p50 P50 Latency (ms)");
  lines.push("# TYPE mysql_mcp_tool_latency_ms_p50 gauge");
  for (const { safeName, summary } of entries) {
    lines.push(
      `mysql_mcp_tool_latency_ms_p50{tool="${safeName}"} ${summary.p50}`,
    );
  }

  lines.push("# HELP mysql_mcp_tool_latency_ms_p95 P95 Latency (ms)");
  lines.push("# TYPE mysql_mcp_tool_latency_ms_p95 gauge");
  for (const { safeName, summary } of entries) {
    lines.push(
      `mysql_mcp_tool_latency_ms_p95{tool="${safeName}"} ${summary.p95}`,
    );
  }

  lines.push("# HELP mysql_mcp_tool_latency_ms_p99 P99 Latency (ms)");
  lines.push("# TYPE mysql_mcp_tool_latency_ms_p99 gauge");
  for (const { safeName, summary } of entries) {
    lines.push(
      `mysql_mcp_tool_latency_ms_p99{tool="${safeName}"} ${summary.p99}`,
    );
  }

  lines.push(
    "# HELP gen_ai_usage_prompt_tokens_per_call Average tokens per tool call",
  );
  lines.push("# TYPE gen_ai_usage_prompt_tokens_per_call gauge");
  for (const { safeName, summary } of entries) {
    const avg =
      summary.calls > 0 ? Math.round(summary.tokens / summary.calls) : 0;
    lines.push(
      `gen_ai_usage_prompt_tokens_per_call{tool="${safeName}"} ${avg}`,
    );
  }
}

function appendResourceAndCacheMetrics(
  lines: string[],
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  redis: RedisMetric,
): void {
  const resourceEntries: PrecomputedResourceEntry[] = [];
  for (const [uri, metric] of resources.entries()) {
    resourceEntries.push({
      safeUri: escapePromLabel(uri),
      summary: metric.getSummary(),
    });
  }

  lines.push("# HELP mysql_mcp_resource_reads_total Total resource reads");
  lines.push("# TYPE mysql_mcp_resource_reads_total counter");
  for (const { safeUri, summary } of resourceEntries) {
    lines.push(
      `mysql_mcp_resource_reads_total{resource="${safeUri}"} ${summary.reads}`,
    );
  }

  lines.push("# HELP mysql_mcp_resource_read_bytes_total Total resource bytes read");
  lines.push("# TYPE mysql_mcp_resource_read_bytes_total counter");
  for (const { safeUri, summary } of resourceEntries) {
    lines.push(
      `mysql_mcp_resource_read_bytes_total{resource="${safeUri}"} ${summary.readBytes}`,
    );
  }

  const cacheSummary = cache.getSummary();
  lines.push("# HELP mysql_mcp_cache_hits_total Total schema cache hits");
  lines.push("# TYPE mysql_mcp_cache_hits_total counter");
  lines.push(`mysql_mcp_cache_hits_total ${cacheSummary.hits}`);

  lines.push("# HELP mysql_mcp_cache_misses_total Total schema cache misses");
  lines.push("# TYPE mysql_mcp_cache_misses_total counter");
  lines.push(`mysql_mcp_cache_misses_total ${cacheSummary.misses}`);

  lines.push("# HELP mysql_mcp_cache_items_total Current cache items");
  lines.push("# TYPE mysql_mcp_cache_items_total gauge");
  lines.push(`mysql_mcp_cache_items_total ${cacheSummary.items}`);

  lines.push("# HELP mysql_mcp_cache_evictions_total Total schema cache evictions");
  lines.push("# TYPE mysql_mcp_cache_evictions_total counter");
  lines.push(`mysql_mcp_cache_evictions_total ${cacheSummary.evictions}`);

  const redisSummary = redis.getSummary();
  lines.push(
    "# HELP mysql_mcp_redis_rate_limit_exceeded_total Code Mode rate limit rejections",
  );
  lines.push("# TYPE mysql_mcp_redis_rate_limit_exceeded_total counter");
  lines.push(
    `mysql_mcp_redis_rate_limit_exceeded_total ${redisSummary.rateLimitExceeded}`,
  );

  lines.push(
    "# HELP mysql_mcp_redis_fallback_to_memory_total Redis fallback events to in-memory rate limiter",
  );
  lines.push("# TYPE mysql_mcp_redis_fallback_to_memory_total counter");
  lines.push(
    `mysql_mcp_redis_fallback_to_memory_total ${redisSummary.fallbackToMemory}`,
  );

  lines.push(
    "# HELP mysql_mcp_redis_connected Whether Redis is currently connected",
  );
  lines.push("# TYPE mysql_mcp_redis_connected gauge");
  lines.push(`mysql_mcp_redis_connected ${redisSummary.connected ? 1 : 0}`);

  lines.push(
    "# HELP mysql_mcp_redis_lua_eval_latency_p95_ms P95 latency of Redis Lua rate limit eval (ms)",
  );
  lines.push("# TYPE mysql_mcp_redis_lua_eval_latency_p95_ms gauge");
  lines.push(
    `mysql_mcp_redis_lua_eval_latency_p95_ms ${redisSummary.luaEvalP95}`,
  );
}

function appendHttpStaticMetrics(
  lines: string[],
  httpErrors: Record<string, number>,
  httpRxBytes: number,
  httpTxBytes: number,
): void {
  lines.push(
    "# HELP mysql_mcp_http_errors_total HTTP-level errors before tool dispatch",
  );
  lines.push("# TYPE mysql_mcp_http_errors_total counter");
  for (const [code, count] of Object.entries(httpErrors)) {
    lines.push(
      `mysql_mcp_http_errors_total{status_code="${escapePromLabel(code)}"} ${count}`,
    );
  }

  lines.push(
    "# HELP mysql_mcp_http_rx_bytes_total HTTP transport bytes received",
  );
  lines.push("# TYPE mysql_mcp_http_rx_bytes_total counter");
  lines.push(`mysql_mcp_http_rx_bytes_total ${httpRxBytes}`);

  lines.push(
    "# HELP mysql_mcp_http_tx_bytes_total HTTP transport bytes sent",
  );
  lines.push("# TYPE mysql_mcp_http_tx_bytes_total counter");
  lines.push(`mysql_mcp_http_tx_bytes_total ${httpTxBytes}`);
}

function appendRuntimeMetrics(lines: string[], startedAt: number): void {

  const memUsage = process.memoryUsage();
  lines.push("# HELP nodejs_heap_size_used_bytes Node.js heap used memory");
  lines.push("# TYPE nodejs_heap_size_used_bytes gauge");
  lines.push(`nodejs_heap_size_used_bytes ${memUsage.heapUsed}`);

  lines.push("# HELP nodejs_heap_size_total_bytes Node.js heap total memory");
  lines.push("# TYPE nodejs_heap_size_total_bytes gauge");
  lines.push(`nodejs_heap_size_total_bytes ${memUsage.heapTotal}`);

  lines.push("# HELP nodejs_rss_bytes Node.js RSS memory usage");
  lines.push("# TYPE nodejs_rss_bytes gauge");
  lines.push(`nodejs_rss_bytes ${memUsage.rss}`);

  const rawRequests: unknown =
    typeof GET_ACTIVE_REQUESTS === "function"
      ? Reflect.apply(GET_ACTIVE_REQUESTS, process, [])
      : undefined;
  const rawHandles: unknown =
    typeof GET_ACTIVE_HANDLES === "function"
      ? Reflect.apply(GET_ACTIVE_HANDLES, process, [])
      : undefined;
  const activeRequests = Array.isArray(rawRequests) ? rawRequests.length : 0;
  const activeHandles = Array.isArray(rawHandles) ? rawHandles.length : 0;

  lines.push("# HELP nodejs_active_requests_total Node.js active requests");
  lines.push("# TYPE nodejs_active_requests_total gauge");
  lines.push(`nodejs_active_requests_total ${activeRequests}`);

  lines.push("# HELP nodejs_active_handles_total Node.js active handles");
  lines.push("# TYPE nodejs_active_handles_total gauge");
  lines.push(`nodejs_active_handles_total ${activeHandles}`);

  lines.push("# HELP mysql_mcp_uptime_seconds Server uptime in seconds");
  lines.push("# TYPE mysql_mcp_uptime_seconds gauge");
  lines.push(
    `mysql_mcp_uptime_seconds ${Math.floor((Date.now() - startedAt) / 1000)}`,
  );
}

/**
 * Build the cacheable static Prometheus prefix (tools, resources, cache, redis).
 */
export function formatPrometheusPrefix(
  tools: Map<string, ToolMetric>,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  redis: RedisMetric,
): string {
  const lines: string[] = [];
  const toolEntries: PrecomputedToolEntry[] = [];
  for (const [name, metric] of tools.entries()) {
    toolEntries.push({
      safeName: escapePromLabel(name),
      summary: metric.getSummary(),
      errorCategories: metric.errorCategories,
    });
  }

  appendToolMetrics(lines, toolEntries);
  appendLatencyAndTokenRateMetrics(lines, toolEntries);
  appendResourceAndCacheMetrics(lines, resources, cache, redis);
  return lines.join("\n");
}

/**
 * Build the cacheable static HTTP counters block.
 */
export function formatPrometheusHttpBlock(
  httpErrors: Record<string, number>,
  httpRxBytes: number,
  httpTxBytes: number,
): string {
  const lines: string[] = [];
  appendHttpStaticMetrics(lines, httpErrors, httpRxBytes, httpTxBytes);
  return lines.join("\n");
}

/**
 * Build the dynamic pool and Node.js runtime blocks appended on every /metrics scrape.
 */
export function formatPrometheusRuntimeBlocks(
  httpBlock: string,
  poolStatsProvider: (() => PoolStats) | null,
  jsonlPoolStats: Map<number, PoolStats>,
  startedAt: number,
): string {
  const lines: string[] = [];
  appendPoolMetrics(lines, poolStatsProvider, jsonlPoolStats);
  lines.push(httpBlock);
  appendRuntimeMetrics(lines, startedAt);
  return lines.join("\n") + "\n";
}

/**
 * Generates the full Prometheus metrics text output from current metric aggregators.
 */
export function formatPrometheus(
  tools: Map<string, ToolMetric>,
  resources: Map<string, ResourceMetric>,
  cache: CacheMetric,
  redis: RedisMetric,
  httpErrors: Record<string, number>,
  httpRxBytes: number,
  httpTxBytes: number,
  poolStatsProvider: (() => PoolStats) | null,
  jsonlPoolStats: Map<number, PoolStats>,
  startedAt: number,
): string {
  const prefix = formatPrometheusPrefix(tools, resources, cache, redis);
  const httpBlock = formatPrometheusHttpBlock(httpErrors, httpRxBytes, httpTxBytes);
  const tail = formatPrometheusRuntimeBlocks(
    httpBlock,
    poolStatsProvider,
    jsonlPoolStats,
    startedAt,
  );
  return prefix + "\n" + tail;
}

function collectAggregatedPoolStats(
  poolStatsProvider: (() => PoolStats) | null,
  jsonlPoolStats: Map<number, PoolStats>,
): {
  totalSlots: number;
  active: number;
  idle: number;
  waiting: number;
  totalQueries: number;
  connectionErrors: number;
} {
  const agg = {
    totalSlots: 0,
    active: 0,
    idle: 0,
    waiting: 0,
    totalQueries: 0,
    connectionErrors: 0,
  };
  const accumulate = (stats: PoolStats): void => {
    agg.totalSlots += stats.total;
    agg.active += stats.active;
    agg.idle += stats.idle;
    agg.waiting += stats.waiting;
    agg.totalQueries += stats.totalQueries;
    if ("connectionErrors" in stats && typeof stats.connectionErrors === "number") {
      agg.connectionErrors += stats.connectionErrors;
    }
  };
  if (poolStatsProvider) accumulate(poolStatsProvider());
  for (const stats of jsonlPoolStats.values()) accumulate(stats);
  return agg;
}

function appendPoolMetrics(
  lines: string[],
  poolStatsProvider: (() => PoolStats) | null,
  jsonlPoolStats: Map<number, PoolStats>,
): void {
  const { totalSlots, active, idle, waiting, totalQueries, connectionErrors } =
    collectAggregatedPoolStats(poolStatsProvider, jsonlPoolStats);
  if (totalSlots <= 0 && totalQueries <= 0) return;

  const utilization = totalSlots > 0 ? active / totalSlots : 0;
  lines.push(
    "# HELP mysql_mcp_pool_connections_total Total connection slots in pool",
    "# TYPE mysql_mcp_pool_connections_total gauge",
    `mysql_mcp_pool_connections_total ${totalSlots}`,
    "# HELP mysql_mcp_pool_utilization_ratio Connection pool utilization percentage (0.0 to 1.0)",
    "# TYPE mysql_mcp_pool_utilization_ratio gauge",
    `mysql_mcp_pool_utilization_ratio ${utilization}`,
    "# HELP mysql_mcp_pool_connections_active Currently in-use connections",
    "# TYPE mysql_mcp_pool_connections_active gauge",
    `mysql_mcp_pool_connections_active ${active}`,
    "# HELP mysql_mcp_pool_connections_idle Available idle connections",
    "# TYPE mysql_mcp_pool_connections_idle gauge",
    `mysql_mcp_pool_connections_idle ${idle}`,
    "# HELP mysql_mcp_pool_connections_waiting Queries waiting for connection",
    "# TYPE mysql_mcp_pool_connections_waiting gauge",
    `mysql_mcp_pool_connections_waiting ${waiting}`,
    "# HELP mysql_mcp_pool_queries_total Cumulative queries through pool",
    "# TYPE mysql_mcp_pool_queries_total counter",
    `mysql_mcp_pool_queries_total ${totalQueries}`,
    "# HELP mysql_mcp_pool_connection_errors_total Cumulative connection errors",
    "# TYPE mysql_mcp_pool_connection_errors_total counter",
    `mysql_mcp_pool_connection_errors_total ${connectionErrors}`,
  );
}
