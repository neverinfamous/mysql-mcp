/**
 * mysql-mcp — Historical Metrics Delta Merger
 *
 * Extracted from historical.ts for modularity.
 */

import { ToolMetric } from "../models.js";
import { getCachedRingPercentiles } from "./jsonl-loader.js";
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
    const histErrors = Math.max(
      metric.errors["historical"] ?? 0,
      errorsBaseline + row.live_errors,
    );
    if (histErrors > 0) {
      metric.errors["historical"] = histErrors;
    }
    metric.tokens = Math.max(metric.tokens, tokensBaseline + row.live_tokens);
    metric.completionTokens = Math.max(
      metric.completionTokens,
      completionTokensBaseline + row.live_completion_tokens,
    );

    const durations = row.durations;
    if (!metric.hasLocalActivity() && durations && durations.length > 0) {
      const pct = getCachedRingPercentiles(durations);
      metric.loaded_p50 = pct.p50;
      metric.loaded_p95 = pct.p95;
      metric.loaded_p99 = pct.p99;
    }
  }
}

function hasClearableCategoryOrErrorKeys(tools: Map<string, ToolMetric>): boolean {
  for (const metric of tools.values()) {
    if (Object.keys(metric.errorCategories).length > 0) return true;
    for (const errKey of Object.keys(metric.errors)) {
      if (errKey !== "historical") return true;
    }
  }
  return false;
}

/**
 * Reset and merge live error categories and error types against snapshot baselines.
 */
export function applyCategoryDeltas(
  parsedLiveCategoryRows: LiveCategoryRow[],
  tools: Map<string, ToolMetric>,
  baselines: SnapshotBaselines,
): void {
  if (tools.size === 0 && parsedLiveCategoryRows.length === 0) {
    return;
  }
  if (
    parsedLiveCategoryRows.length === 0 &&
    baselines.categories.size === 0 &&
    baselines.errors.size === 0 &&
    !hasClearableCategoryOrErrorKeys(tools)
  ) {
    return;
  }

  for (const [toolName, metric] of tools.entries()) {
    const catBaseline = baselines.categories.get(toolName);
    if (catBaseline !== undefined) {
      metric.errorCategories = { ...catBaseline };
    } else if (Object.keys(metric.errorCategories).length > 0) {
      metric.errorCategories = {};
    }

    const errBaseline = baselines.errors.get(toolName);
    const historical = metric.errors["historical"] ?? 0;
    if (errBaseline !== undefined) {
      metric.errors = { ...errBaseline, historical };
    } else {
      let hasOtherErrKey = false;
      for (const k of Object.keys(metric.errors)) {
        if (k !== "historical") {
          hasOtherErrKey = true;
          break;
        }
      }
      if (hasOtherErrKey) {
        metric.errors = historical > 0 ? { historical } : {};
      }
    }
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
