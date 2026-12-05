/**
 * MySQL sys Schema Tools - Performance Formatting & Query Helpers
 */

import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { sanitizeLogText, sanitizeLogValue } from "../../../../utils/log-sanitizer.js";

/** [INTENT] Coerce an arbitrary row value into a formatter input without assertions. */
function toFormatInput(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

/** Format picoseconds into a human-readable duration string. */
export function formatTime(
  picoseconds: number | string | null | undefined,
): string | null {
  if (picoseconds == null) return null;
  const p = toFiniteNumber(picoseconds);
  if (p === null) return String(picoseconds);
  if (p === 0) return "0 ps";
  if (p < 1000) return `${p.toFixed(2)} ps`;
  if (p < 1000000) return `${(p / 1000).toFixed(2)} ns`;
  if (p < 1000000000) return `${(p / 1000000).toFixed(2)} us`;
  if (p < 1000000000000) return `${(p / 1000000000).toFixed(2)} ms`;
  if (p < 60000000000000) return `${(p / 1000000000000).toFixed(2)} s`;
  if (p < 3600000000000000) return `${(p / 60000000000000).toFixed(2)} min`;
  return `${(p / 3600000000000000).toFixed(2)} h`;
}

/** Format bytes into a human-readable binary size string. */
export function formatBytes(
  bytes: number | string | null | undefined,
): string | null {
  if (bytes == null) return null;
  const b = toFiniteNumber(bytes);
  if (b === null) return String(bytes);
  if (b === 0) return "0 bytes";
  if (b < 1024) return `${b.toFixed(2)} bytes`;
  if (b < 1048576) return `${(b / 1024).toFixed(2)} KiB`;
  if (b < 1073741824) return `${(b / 1048576).toFixed(2)} MiB`;
  return `${(b / 1073741824).toFixed(2)} GiB`;
}

/** Strip empty/zero metric entries and transform remaining values. */
export function cleanSysMetricRow(
  row: Record<string, unknown>,
  onKey: (key: string, value: unknown) => unknown,
): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (
      value !== 0 &&
      value !== "0" &&
      value !== "  0 ps" &&
      value !== "   0 bytes" &&
      value !== "" &&
      value !== null
    ) {
      cleaned[key] = onKey(key, value);
    }
  }
  return cleaned;
}

/** Format latency columns in statement/wait rows. */
export function cleanLatencyRow(
  row: Record<string, unknown>,
): Record<string, unknown> {
  return cleanSysMetricRow(row, (key, value) => {
    if (key === "total_latency" || key === "avg_latency") {
      return formatTime(toFormatInput(value));
    }
    return typeof value === "string" ? sanitizeLogText(value) : sanitizeLogValue(value);
  });
}

/** Format latency and byte columns in I/O summary rows. */
export function cleanIOMetricRow(
  type: string,
  row: Record<string, unknown>,
): Record<string, unknown> {
  return cleanSysMetricRow(row, (key, value) => {
    if (key.endsWith("_latency")) return formatTime(toFormatInput(value));
    if (
      key === "total_read" ||
      key === "avg_read" ||
      key === "total_written" ||
      key === "avg_write" ||
      (type === "file" && key === "total")
    ) {
      return formatBytes(toFormatInput(value));
    }
    return typeof value === "string" ? sanitizeLogText(value) : sanitizeLogValue(value);
  });
}

/** Build sys wait summary SQL query for a validated wait summary type. */
export function buildWaitSummaryQuery(type: string, actualLimit: number): string {
  const limitStr = String(actualLimit);
  switch (type) {
    case "global":
      return `
        (SELECT events AS event, total, total_latency, avg_latency
         FROM sys.x$waits_global_by_latency
         ORDER BY total_latency DESC
         LIMIT ${limitStr})`;
    case "by_host":
      return `
        (SELECT host, event, total, total_latency, avg_latency
         FROM sys.x$waits_by_host_by_latency
         ORDER BY total_latency DESC
         LIMIT ${limitStr})`;
    case "by_user":
      return `
        (SELECT user, event, total, total_latency, avg_latency
         FROM sys.x$waits_by_user_by_latency
         ORDER BY total_latency DESC
         LIMIT ${limitStr})`;
    case "by_instance":
      return `
        (SELECT
          event_name AS event,
          count_star AS total,
          sum_timer_wait AS total_latency,
          (sum_timer_wait / NULLIF(count_star, 0)) AS avg_latency
         FROM performance_schema.events_waits_summary_by_instance
         ORDER BY total_latency DESC
         LIMIT ${limitStr})`;
    default:
      throw new Error(`Unexpected type: ${type}`);
  }
}

/** Build sys I/O summary SQL query for a validated I/O summary type. */
export function buildIOSummaryQuery(type: string, actualLimit: number): string {
  const limitStr = String(actualLimit);
  switch (type) {
    case "file":
      return `
        (SELECT file, count_read, total_read, avg_read,
          count_write, total_written, avg_write, total, write_pct
         FROM sys.x$io_global_by_file_by_bytes
         ORDER BY total DESC
         LIMIT ${limitStr})`;
    case "table":
      return `
        (SELECT table_schema, table_name, rows_fetched, fetch_latency,
          rows_inserted, insert_latency, rows_updated, update_latency,
          rows_deleted, delete_latency
         FROM sys.x$schema_table_statistics
         ORDER BY (fetch_latency + insert_latency + update_latency + delete_latency) DESC
         LIMIT ${limitStr})`;
    case "global":
      return `
        (SELECT event_name, total, total_latency, avg_latency
         FROM sys.x$io_global_by_wait_by_latency
         ORDER BY total_latency DESC
         LIMIT ${limitStr})`;
    default:
      throw new Error(`Unexpected type: ${type}`);
  }
}
