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
