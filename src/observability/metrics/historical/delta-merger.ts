/**
 * mysql-mcp — Historical Metrics Delta Merger
 *
 * Extracted from historical.ts for modularity.
 */

import { ToolMetric } from "../models.js";
import type {
  LiveCategoryRow,
  LiveMetricRow,
  SnapshotBaselines,
} from "./sqlite-loader.js";

/**
 * Merge live audit_logs deltas with snapshot baselines idempotently via Math.max.
 */
export function applyLiveDeltas(
  parsedLiveRows: LiveMetricRow[],
  tools: Map<string, ToolMetric>,
  baselines: SnapshotBaselines,
): void {
  for (const row of parsedLiveRows) {
    let metric = tools.get(row.tool);
    if (!metric) {
      metric = new ToolMetric();
      tools.set(row.tool, metric);
    }

    const callsBaseline = baselines.calls.get(row.tool) ?? 0;
    const errorsBaseline = baselines.errorCount.get(row.tool) ?? 0;
    const tokensBaseline = baselines.tokens.get(row.tool) ?? 0;
    const completionTokensBaseline = baselines.completionTokens.get(row.tool) ?? 0;

    metric.calls = Math.max(metric.calls, callsBaseline + row.live_calls);
    metric.errors["historical"] = Math.max(
      metric.errors["historical"] ?? 0,
      errorsBaseline + row.live_errors,
    );
    metric.tokens = Math.max(metric.tokens, tokensBaseline + row.live_tokens);
    metric.completionTokens = Math.max(
      metric.completionTokens,
      completionTokensBaseline + row.live_completion_tokens,
    );

    const durations = row.durations;
    if (!metric.hasLocalActivity() && durations && durations.length > 0) {
      durations.sort((a, b) => a - b);
      const getP = (p: number): number => {
        const idx = Math.floor((durations.length - 1) * p);
        return durations[idx] ?? 0;
      };
      metric.loaded_p50 = getP(0.5);
      metric.loaded_p95 = getP(0.95);
      metric.loaded_p99 = getP(0.99);
    }
  }
}

/**
 * Reset and merge live error categories and error types against snapshot baselines.
 */
export function applyCategoryDeltas(
  parsedLiveCategoryRows: LiveCategoryRow[],
  tools: Map<string, ToolMetric>,
  baselines: SnapshotBaselines,
): void {
  for (const [toolName, metric] of tools.entries()) {
    const catBaseline = baselines.categories.get(toolName) ?? {};
    metric.errorCategories = { ...catBaseline };

    const errBaseline = baselines.errors.get(toolName) ?? {};
    const historical = metric.errors["historical"] ?? 0;
    metric.errors = { ...errBaseline, historical };
  }

  for (const row of parsedLiveCategoryRows) {
    const metric = tools.get(row.tool);
    if (!metric) continue;
    if (row.category !== undefined) {
      const prevCat = Object.hasOwn(metric.errorCategories, row.category)
        ? metric.errorCategories[row.category]
        : undefined;
      Object.defineProperty(metric.errorCategories, row.category, {
        value: (typeof prevCat === "number" ? prevCat : 0) + row.cat_errors,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (row.type !== undefined) {
      const prevErr = Object.hasOwn(metric.errors, row.type)
        ? metric.errors[row.type]
        : undefined;
      Object.defineProperty(metric.errors, row.type, {
        value: (typeof prevErr === "number" ? prevErr : 0) + row.cat_errors,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
}
