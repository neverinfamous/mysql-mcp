/**
 * MySQL Performance Tools - Optimizer Trace Helpers
 *
 * Extracted from optimizer-trace.ts to stay cleanly under file size limits.
 */

import { isRecord } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";
import { estimateObjectBytes } from "../../../../utils/tokens.js";
import { setOwnProp } from "../../schemas/preprocess/core.js";

const MAX_TRACE_DEPTH = 20;
const MAX_TRACE_BYTES = 256 * 1024;

interface TraceSummaryDecision {
  type: string;
  table?: string;
  method?: string;
  index?: string;
  accessType?: string;
  estimatedRows?: number;
  estimatedCost?: number;
}

interface TraceSummaryResult {
  success?: boolean;
  data?: {
    query: string;
    decisions: TraceSummaryDecision[];
  };
  error?: string;
}

interface OptRowsEstimationItem {
  table?: string;
  rows?: number;
  cost?: number;
  table_type?: string;
  table_scan?: { rows: number; cost: number };
  range_analysis?: {
    table_scan?: { rows: number; cost: number };
    chosen_range_access_summary?: {
      range_access_plan?: { type: string; index: string; rows: number };
      cost_for_plan?: number;
      chosen?: boolean;
    };
  };
}

interface OptExecPlanItem {
  table?: string;
  best_access_path?: {
    considered_access_paths?: {
      access_type?: string;
      index?: string;
      rows?: number;
      cost?: number;
      chosen?: boolean;
    }[];
  };
}

function collectEstimationDecisions(
  estimations: OptRowsEstimationItem[],
  decisions: TraceSummaryDecision[],
): void {
  for (const est of estimations) {
    if (est.table_type === "const") {
      decisions.push({
        type: "const_lookup",
        ...(est.table !== undefined ? { table: est.table } : {}),
        ...(est.rows !== undefined ? { estimatedRows: est.rows } : {}),
        ...(est.cost !== undefined ? { estimatedCost: est.cost } : {}),
      });
    }
    const rangeAnalysis = est.range_analysis;
    if (rangeAnalysis?.chosen_range_access_summary?.chosen) {
      const plan = rangeAnalysis.chosen_range_access_summary;
      decisions.push({
        type: "index_selection",
        ...(est.table !== undefined ? { table: est.table } : {}),
        ...(plan.range_access_plan?.type !== undefined ? { method: plan.range_access_plan.type } : {}),
        ...(plan.range_access_plan?.index !== undefined ? { index: plan.range_access_plan.index } : {}),
        ...(plan.range_access_plan?.rows !== undefined ? { estimatedRows: plan.range_access_plan.rows } : {}),
        ...(plan.cost_for_plan !== undefined ? { estimatedCost: plan.cost_for_plan } : {}),
      });
    } else if (rangeAnalysis?.table_scan) {
      decisions.push({
        type: "table_scan",
        ...(est.table !== undefined ? { table: est.table } : {}),
        estimatedRows: rangeAnalysis.table_scan.rows,
        estimatedCost: rangeAnalysis.table_scan.cost,
      });
    } else if (est.table_scan) {
      decisions.push({
        type: "table_scan",
        ...(est.table !== undefined ? { table: est.table } : {}),
        estimatedRows: est.table_scan.rows,
        estimatedCost: est.table_scan.cost,
      });
    }
  }
}

function collectPlanDecisions(
  plans: OptExecPlanItem[],
  decisions: TraceSummaryDecision[],
): void {
  for (const plan of plans) {
    const chosen = plan.best_access_path?.considered_access_paths?.find(
      (p) => p.chosen,
    );
    if (!chosen) continue;
    decisions.push({
      type: "access_path",
      ...(plan.table !== undefined ? { table: plan.table } : {}),
      ...(chosen.access_type !== undefined ? { accessType: chosen.access_type } : {}),
      ...(chosen.index !== undefined ? { index: chosen.index } : {}),
      ...(chosen.rows !== undefined ? { estimatedRows: chosen.rows } : {}),
      ...(chosen.cost !== undefined ? { estimatedCost: chosen.cost } : {}),
    });
  }
}

function parseRowsEstimationItem(raw: unknown): OptRowsEstimationItem | null {
  if (!isRecord(raw)) return null;
  const item: OptRowsEstimationItem = {};
  if (typeof raw["table"] === "string") item.table = raw["table"];
  if (typeof raw["rows"] === "number") item.rows = raw["rows"];
  if (typeof raw["cost"] === "number") item.cost = raw["cost"];
  if (typeof raw["table_type"] === "string") item.table_type = raw["table_type"];
  if (isRecord(raw["table_scan"]) && typeof raw["table_scan"]["rows"] === "number" && typeof raw["table_scan"]["cost"] === "number") {
    item.table_scan = { rows: raw["table_scan"]["rows"], cost: raw["table_scan"]["cost"] };
  }
  if (isRecord(raw["range_analysis"])) {
    const ra = raw["range_analysis"];
    const rangeAnalysis: NonNullable<OptRowsEstimationItem["range_analysis"]> = {};
    if (isRecord(ra["table_scan"]) && typeof ra["table_scan"]["rows"] === "number" && typeof ra["table_scan"]["cost"] === "number") {
      rangeAnalysis.table_scan = { rows: ra["table_scan"]["rows"], cost: ra["table_scan"]["cost"] };
    }
    if (isRecord(ra["chosen_range_access_summary"])) {
      const s = ra["chosen_range_access_summary"];
      const summary: NonNullable<typeof rangeAnalysis.chosen_range_access_summary> = {};
      if (typeof s["chosen"] === "boolean") summary.chosen = s["chosen"];
      if (typeof s["cost_for_plan"] === "number") summary.cost_for_plan = s["cost_for_plan"];
      if (isRecord(s["range_access_plan"]) && typeof s["range_access_plan"]["type"] === "string" && typeof s["range_access_plan"]["index"] === "string" && typeof s["range_access_plan"]["rows"] === "number") {
        summary.range_access_plan = { type: s["range_access_plan"]["type"], index: s["range_access_plan"]["index"], rows: s["range_access_plan"]["rows"] };
      }
      rangeAnalysis.chosen_range_access_summary = summary;
    }
    item.range_analysis = rangeAnalysis;
  }
  return item;
}

function parseExecPlanItem(raw: unknown): OptExecPlanItem | null {
  if (!isRecord(raw)) return null;
  const item: OptExecPlanItem = {};
  if (typeof raw["table"] === "string") item.table = raw["table"];
  if (isRecord(raw["best_access_path"]) && Array.isArray(raw["best_access_path"]["considered_access_paths"])) {
    const paths = raw["best_access_path"]["considered_access_paths"]
      .filter(isRecord)
      .map((p) => ({
        ...(typeof p["access_type"] === "string" ? { access_type: p["access_type"] } : {}),
        ...(typeof p["index"] === "string" ? { index: p["index"] } : {}),
        ...(typeof p["rows"] === "number" ? { rows: p["rows"] } : {}),
        ...(typeof p["cost"] === "number" ? { cost: p["cost"] } : {}),
        ...(typeof p["chosen"] === "boolean" ? { chosen: p["chosen"] } : {}),
      }));
    item.best_access_path = { considered_access_paths: paths };
  }
  return item;
}

function collectTraceDecisions(parsed: unknown, decisions: TraceSummaryDecision[]): void {
  if (!isRecord(parsed) || !Array.isArray(parsed["steps"])) {
    throw new Error("Invalid trace data");
  }
  for (const step of parsed["steps"]) {
    if (!isRecord(step) || !isRecord(step["join_optimization"])) continue;
    const optSteps = step["join_optimization"]["steps"];
    if (!Array.isArray(optSteps)) continue;
    for (const optStep of optSteps) {
      if (!isRecord(optStep)) continue;
      if (Array.isArray(optStep["rows_estimation"])) {
        const items = optStep["rows_estimation"]
          .map(parseRowsEstimationItem)
          .filter((v): v is OptRowsEstimationItem => v !== null);
        collectEstimationDecisions(items, decisions);
      }
      if (Array.isArray(optStep["considered_execution_plans"])) {
        const plans = optStep["considered_execution_plans"]
          .map(parseExecPlanItem)
          .filter((v): v is OptExecPlanItem => v !== null);
        collectPlanDecisions(plans, decisions);
      }
    }
  }
}

function extractTraceSummaryFromParsed(
  parsed: unknown,
  query: string,
): TraceSummaryResult {
  const decisions: TraceSummaryDecision[] = [];
  collectTraceDecisions(parsed, decisions);
  return { success: true, data: { query, decisions } };
}

/**
 * Extract key optimization decisions from full optimizer trace for summary mode.
 */
export function extractTraceSummary(
  rows: Record<string, unknown>[] | undefined,
  query: string,
): TraceSummaryResult {
  const decisions: TraceSummaryDecision[] = [];
  const traceStr = rows?.[0]?.["TRACE"];
  if (!rows || rows.length === 0) {
    return {
      success: false,
      error: "No trace data available",
      data: { query, decisions },
    };
  }
  if (typeof traceStr !== "string") {
    return {
      success: false,
      error: "Invalid trace format",
      data: { query, decisions },
    };
  }

  try {
    const parsed: unknown = JSON.parse(traceStr);
    return extractTraceSummaryFromParsed(parsed, query);
  } catch {
    return {
      success: false,
      error: "Failed to parse trace",
      data: { query, decisions },
    };
  }
}

const PRUNED_TRACE_KEYS = new Set([
  "MISSING_BYTES_BEYOND_MAX_MEM_SIZE",
  "INSUFFICIENT_PRIVILEGES",
  "expanded_query",
  "condition_processing",
  "transformations_to_nested_joins",
  "attaching_conditions_to_tables",
  "ref_optimizer_key_uses",
  "table_dependencies",
  "finalizing_table_conditions",
  "analyzing_range_alternatives",
  "join_preparation",
  "join_execution",
  "potential_range_indexes",
  "best_covering_index_scan",
  "refine_plan",
  "rest_of_plan",
  "plan_prefix",
]);

function isRejectedTraceNode(val: unknown): boolean {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    return false;
  }
  const r: Record<string, unknown> = isRecord(val) ? val : {};
  return (
    r["usable"] === false ||
    r["chosen"] === false ||
    r["pruned_by_cost"] === true ||
    r["pruned_by_heuristic"] === true
  );
}

export function deepCleanTrace(obj: unknown, depth = 0): unknown {
  if (depth >= MAX_TRACE_DEPTH) {
    return { _truncated: true };
  }
  if (Array.isArray(obj)) {
    const arr = obj
      .filter((item) => !isRejectedTraceNode(item))
      .map((item) => deepCleanTrace(item, depth + 1))
      .filter((v) => v !== undefined);
    return arr.length > 0 ? arr : undefined;
  }
  if (typeof obj === "string") return sanitizeLogText(obj);
  if (typeof obj !== "object" || obj === null) return obj;

  const res: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PRUNED_TRACE_KEYS.has(k)) continue;
    if (k === "considered_access_paths" && Array.isArray(v) && v.length === 0) {
      continue;
    }
    if ((k === "chosen" || k === "usable") && v === true) continue;
    const cleaned = deepCleanTrace(v, depth + 1);
    if (cleaned !== undefined && !isRejectedTraceNode(cleaned)) {
      setOwnProp(res, k, cleaned);
    }
  }
  return Object.keys(res).length > 0 ? res : undefined;
}

function parseTraceRowsInternal(rows: unknown[]): {
  cleanedRows: unknown[];
  hasFirstParsed: boolean;
  firstParsed: unknown;
} {
  let hasFirstParsed = false;
  let firstParsed: unknown;
  const cleanedRows = rows.map((r, idx) => {
    if (typeof r !== "object" || r === null || !("TRACE" in r)) return r;
    const traceRow: Record<string, unknown> = isRecord(r) ? r : {};
    const rawTrace = traceRow["TRACE"];
    if (typeof rawTrace !== "string") return r;
    try {
      const parsed: unknown = JSON.parse(rawTrace);
      if (idx === 0) {
        hasFirstParsed = true;
        firstParsed = parsed;
      }
      const newRow: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(r)) {
        if (k === "TRACE") {
          newRow[k] = deepCleanTrace(parsed);
        } else if (
          (k === "MISSING_BYTES_BEYOND_MAX_MEM_SIZE" ||
            k === "INSUFFICIENT_PRIVILEGES") &&
          v === 0
        ) {
          continue;
        } else {
          newRow[k] = sanitizeLogValue(v);
        }
      }
      return newRow;
    } catch (err) {
      logger.debug("Failed to parse optimizer trace JSON row", { error: String(err) });
      return sanitizeLogValue(r);
    }
  });
  return { cleanedRows, hasFirstParsed, firstParsed };
}

export function parseTraceRows(rows: unknown[]): unknown[] {
  return parseTraceRowsInternal(rows).cleanedRows;
}

/**
 * Format summary or size-bounded full optimizer trace response with UTF-8 token estimate.
 */
export function buildTraceResponse(
  rows: unknown,
  query: string,
  summary: boolean,
): Record<string, unknown> {
  const safeQuery = sanitizeLogText(query);
  if (summary) {
    const traceRows: Record<string, unknown>[] = Array.isArray(rows)
      ? rows.filter(
          (r): r is Record<string, unknown> =>
            typeof r === "object" && r !== null && !Array.isArray(r),
        )
      : [];
    const rawResponse = extractTraceSummary(traceRows, safeQuery);
    const sanitized = sanitizeLogValue(rawResponse);
    const response = isRecord(sanitized) ? sanitized : rawResponse;
    const tokenEstimate = Math.ceil(estimateObjectBytes(response) / 4);
    return { ...response, metrics: { tokenEstimate } };
  }

  let parsedInfo: ReturnType<typeof parseTraceRowsInternal> | undefined;
  let trace: unknown;
  if (Array.isArray(rows)) {
    parsedInfo = parseTraceRowsInternal(rows);
    trace = parsedInfo.cleanedRows;
  } else {
    trace = sanitizeLogValue(rows);
  }
  const sanitizedTrace = sanitizeLogValue(trace);
  const serializedTrace = JSON.stringify(sanitizedTrace ?? null);
  const traceBytes = Buffer.byteLength(serializedTrace, "utf8");
  if (traceBytes > MAX_TRACE_BYTES) {
    let summaryFallback: TraceSummaryResult;
    if (parsedInfo?.hasFirstParsed) {
      try {
        summaryFallback = extractTraceSummaryFromParsed(parsedInfo.firstParsed, safeQuery);
      } catch {
        summaryFallback = {
          success: true,
          data: { query: safeQuery, decisions: [] },
        };
      }
    } else {
      const traceRows = Array.isArray(rows)
        ? rows.filter(
            (r): r is Record<string, unknown> =>
              typeof r === "object" && r !== null && !Array.isArray(r),
          )
        : undefined;
      summaryFallback = extractTraceSummary(traceRows, safeQuery);
    }
    const truncatedTrace = {
      _truncated: true,
      maxBytes: MAX_TRACE_BYTES,
      summary: sanitizeLogValue(summaryFallback.data?.decisions ?? []),
    };
    const response = {
      success: true,
      data: { query: safeQuery, trace: truncatedTrace, _truncated: true },
    };
    const tokenEstimate = Math.ceil(estimateObjectBytes(response) / 4);
    return { ...response, metrics: { tokenEstimate } };
  }
  const envelopePrefixBytes = 28 + Buffer.byteLength(JSON.stringify(safeQuery), "utf8") + 9;
  const responseBytes =
    sanitizedTrace === undefined
      ? Buffer.byteLength(JSON.stringify({ success: true, data: { query: safeQuery } }), "utf8")
      : envelopePrefixBytes + traceBytes + 2;
  const tokenEstimate = Math.ceil(responseBytes / 4);
  return {
    success: true,
    data: { query: safeQuery, trace: sanitizedTrace },
    metrics: { tokenEstimate },
  };
}
