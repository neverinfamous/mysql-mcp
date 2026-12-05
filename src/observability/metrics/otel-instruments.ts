/**
 * mysql-mcp — OpenTelemetry Metric Instruments Helper
 *
 * Extracted from metrics/registry.ts to keep modules modular and under 450 lines.
 */

import type { Histogram, Counter } from "@opentelemetry/api";
import { getMeter } from "../tracing.js";

/** OpenTelemetry instruments initialized from the shared meter. */
export interface OtelInstruments {
  toolDuration: Histogram;
  toolCalls: Counter;
  tokenUsage: Counter;
}

interface CachedToolOtelAttrs {
  ok: { tool: string; success: "true" };
  fail: { tool: string; success: "false" };
  token: { tool: string };
}

const toolOtelAttrsCache = new Map<string, CachedToolOtelAttrs>();

/** Record OTel tool call duration, count, and token metrics with cached per-tool attribute objects. */
export function recordToolOtelMetrics(
  instruments: {
    toolDuration?: Histogram | null;
    toolCalls?: Counter | null;
    tokenUsage?: Counter | null;
  },
  toolName: string,
  durationMs: number,
  success: boolean,
  tokens: number,
): void {
  const { toolDuration, toolCalls, tokenUsage } = instruments;
  const hasDuration = toolDuration !== undefined && toolDuration !== null;
  const hasCalls = toolCalls !== undefined && toolCalls !== null;
  const hasTokenUsage = tokens > 0 && tokenUsage !== undefined && tokenUsage !== null;
  if (!hasDuration && !hasCalls && !hasTokenUsage) {
    return;
  }
  let cached = toolOtelAttrsCache.get(toolName);
  if (cached === undefined) {
    cached = {
      ok: { tool: toolName, success: "true" },
      fail: { tool: toolName, success: "false" },
      token: { tool: toolName },
    };
    toolOtelAttrsCache.set(toolName, cached);
  }
  const attrs = success ? cached.ok : cached.fail;
  toolDuration?.record(durationMs / 1000, attrs);
  toolCalls?.add(1, attrs);
  if (tokens > 0) {
    tokenUsage?.add(tokens, cached.token);
  }
}

/**
 * Initialize OTel instruments lazily (no-ops when no MeterProvider is registered).
 */
export function createOtelInstruments(): OtelInstruments {
  const meter = getMeter();
  return {
    toolDuration: meter.createHistogram("gen_ai.server.request.duration", {
      description: "MCP tool execution duration",
      unit: "s",
      advice: {
        explicitBucketBoundaries: [
          0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5, 10,
        ],
      },
    }),
    toolCalls: meter.createCounter("gen_ai.server.request.count", {
      description: "Total MCP tool call count",
      unit: "{call}",
    }),
    tokenUsage: meter.createCounter("gen_ai.server.token.usage", {
      description: "Total token usage across MCP tool calls",
      unit: "{token}",
    }),
  };
}
