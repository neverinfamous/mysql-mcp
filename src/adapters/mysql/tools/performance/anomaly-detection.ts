/**
 * MySQL Performance Tools - Anomaly Detection
 *
 * Lightweight anomaly detectors that compare current state against
 * norms using MySQL system views. Returns risk scores, trend analysis,
 * and actionable recommendations.
 *
 * Tools:
 *   - mysql_detect_query_anomalies: variance analysis via events_statements_summary_by_digest
 *   - mysql_detect_bloat_risk: multi-factor bloat/fragmentation risk scoring
 *
 * Shared helpers (exported for connection-analysis.ts):
 *   - toNum, toStr, riskFromScore, RiskLevel
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  DetectQueryAnomaliesSchemaBase,
  DetectQueryAnomaliesSchema,
  DetectQueryAnomaliesOutputSchema,
  DetectBloatRiskSchemaBase,
  DetectBloatRiskSchema,
  DetectBloatRiskOutputSchema,
} from "../../schemas/index.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import { READ_ONLY } from "../../../../utils/annotations.js";
import { toFiniteNumber } from "../../../../utils/type-guards.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import {
  hasResourceScopeRestrictions,
  isTableAllowedByAuthScope,
} from "../../../../auth/scope-enforcement.js";
import { ValidationError, ExtensionNotAvailableError } from "../../../../types/index.js";

// Shared Helpers (exported for connection-analysis.ts)

export type RiskLevel = "low" | "moderate" | "high" | "critical";

export const toNum = (val: unknown): number => toFiniteNumber(val) ?? 0;

export const toStr = (val: unknown, fallback = ""): string =>
  typeof val === "string" ? val : fallback;

export function riskFromScore(score: number): RiskLevel {
  if (score >= 80) return "critical";
  if (score >= 60) return "high";
  if (score >= 40) return "moderate";
  return "low";
}



// 1. mysql_detect_query_anomalies

function computeQueryAnomalyRisk(
  anomalyCount: number,
  maxVariance: number,
): RiskLevel {
  let riskScore = 0;
  if (anomalyCount >= 10) riskScore += 40;
  else if (anomalyCount >= 5) riskScore += 25;
  else if (anomalyCount >= 1) riskScore += 10;

  if (maxVariance >= 100) riskScore += 50;
  else if (maxVariance >= 50) riskScore += 30;
  else if (maxVariance >= 20) riskScore += 15;

  return riskFromScore(riskScore);
}

async function executeDetectQueryAnomalies(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { threshold, minCalls } = DetectQueryAnomaliesSchema.parse(params);

    // PICO_TO_MS = 1,000,000,000
    let countResult;
    let result;
    try {
      [countResult, result] = await Promise.all([
        adapter.executeReadQuery(
          `SELECT COUNT(*) AS total FROM performance_schema.events_statements_summary_by_digest WHERE COUNT_STAR >= ?`,
          [minCalls],
        ),
        adapter.executeReadQuery(
          `
      SELECT
        LEFT(DIGEST_TEXT, 150) AS query_preview,
        SCHEMA_NAME AS db_schema,
        COUNT_STAR AS calls,
        ROUND(AVG_TIMER_WAIT / 1000000000, 3) AS avg_exec_time_ms,
        ROUND(MAX_TIMER_WAIT / 1000000000, 3) AS max_exec_time_ms,
        ROUND(MAX_TIMER_WAIT / NULLIF(AVG_TIMER_WAIT, 0), 2) AS variance_ratio,
        ROUND(SUM_TIMER_WAIT / 1000000000, 2) AS total_exec_time_ms
      FROM performance_schema.events_statements_summary_by_digest
      WHERE COUNT_STAR >= ?
        AND AVG_TIMER_WAIT > 0
        AND MAX_TIMER_WAIT < 86400000000000000
        AND (MAX_TIMER_WAIT / AVG_TIMER_WAIT) > ?
      ORDER BY (MAX_TIMER_WAIT / AVG_TIMER_WAIT) DESC
      LIMIT 10
    `,
          [minCalls, threshold],
        ),
      ]);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err !== null && typeof err === "object" && "code" in err && typeof err.code === "string"
          ? err.code
          : "";
      const isPerfSchemaUnavailable =
        code === "ER_NO_SUCH_TABLE" ||
        code === "ER_TABLEACCESS_DENIED_ERROR" ||
        code === "ER_DBACCESS_DENIED_ERROR" ||
        /performance_schema|doesn't exist|command denied|access denied|unknown table/i.test(msg);
      if (isPerfSchemaUnavailable) {
        throw new ExtensionNotAvailableError("performance_schema", {
          message: "performance_schema is disabled or inaccessible.",
        });
      }
      throw err;
    }
    const totalAnalyzed = toNum(countResult.rows?.[0]?.["total"]);

    const anomalies = (result.rows ?? []).map((row) => ({
      queryPreview: sanitizeLogText(toStr(row["query_preview"])),
      schema: toStr(row["db_schema"]),
      calls: toNum(row["calls"]),
      avgExecTimeMs: toNum(row["avg_exec_time_ms"]),
      maxExecTimeMs: toNum(row["max_exec_time_ms"]),
      varianceRatio: toNum(row["variance_ratio"]),
      totalExecTimeMs: toNum(row["total_exec_time_ms"]),
    }));

    const anomalyCount = anomalies.length;
    const maxVariance =
      anomalies.length > 0 ? (anomalies[0]?.varianceRatio ?? 0) : 0;
    const riskLevel = computeQueryAnomalyRisk(anomalyCount, maxVariance);
    const summary =
      anomalyCount === 0
        ? `No query anomalies detected (analyzed ${String(totalAnalyzed)} queries with variance threshold ${String(threshold)}x)`
        : `${String(anomalyCount)} anomalous queries detected out of ${String(totalAnalyzed)} analyzed (threshold: ${String(threshold)}x, max variance: ${String(maxVariance)}x)`;

    return withTokenEstimate({
      success: true,
      data: { anomalies, riskLevel, totalAnalyzed, anomalyCount, summary },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createDetectQueryAnomaliesTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_detect_query_anomalies",
    title: "Detect Query Anomalies",
    description:
      "Detects queries deviating from their historical execution time norms using MAX/AVG variance analysis. Requires performance_schema.",
    inputSchema: DetectQueryAnomaliesSchemaBase,
    outputSchema: DetectQueryAnomaliesOutputSchema,
    group: "performance",
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeDetectQueryAnomalies(adapter, params),
  };
}

// 2. mysql_detect_bloat_risk

async function resolveBloatFilters(
  adapter: MySQLAdapter,
  schema: string | undefined,
  table: string | undefined,
  restrictedScopes?: string[],
): Promise<{
  schemaFilter: string;
  tableFilter: string;
  queryParams: unknown[];
}> {
  const queryParams: unknown[] = [];
  let schemaFilter = `TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'sys', 'mysql')`;
  if (schema && !/^[a-zA-Z0-9_$-]+$/.test(schema)) {
    throw new ValidationError("Invalid schema name");
  }
  let tableFilter = "1=1";
  if (table && !/^[a-zA-Z0-9_$-]+$/.test(table)) {
    throw new ValidationError("Invalid table name");
  }

  const [schemaExists, tableExists] = await Promise.all([
    schema
      ? adapter.executeReadQuery(
          `SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?`,
          [schema],
        )
      : Promise.resolve(null),
    table
      ? adapter.executeReadQuery(
          schema
            ? `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_NAME = ? AND TABLE_SCHEMA = ?`
            : `SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES WHERE TABLE_NAME = ? AND ${schemaFilter}`,
          schema ? [table, schema] : [table],
        )
      : Promise.resolve(null),
  ]);

  if (schema) {
    if (!schemaExists?.rows || schemaExists.rows.length === 0) {
      throw new ValidationError(`Database '${schema}' does not exist`);
    }
    schemaFilter = `TABLE_SCHEMA = ?`;
    queryParams.push(schema);
  }

  if (table) {
    let matchedRows = tableExists?.rows ?? [];
    if (restrictedScopes !== undefined && !schema) {
      matchedRows = matchedRows.filter((r) =>
        isTableAllowedByAuthScope(
          restrictedScopes,
          toStr(r["TABLE_SCHEMA"]),
          toStr(r["TABLE_NAME"]) || table,
        ),
      );
    }
    if (matchedRows.length === 0) {
      throw new ValidationError(`Table '${table}' does not exist`);
    }
    tableFilter = `TABLE_NAME = ?`;
    queryParams.push(table);
  }

  return { schemaFilter, tableFilter, queryParams };
}

function scoreTableBloatRow(row: Record<string, unknown>): {
  schema: string;
  tableName: string;
  engine: string;
  rowCount: number;
  dataMb: number;
  indexMb: number;
  freeMb: number;
  fragmentationPct: number;
  riskScore: number;
  riskLevel: RiskLevel;
  recommendations: string[];
} {
  const dataBytes = toNum(row["data_bytes"]);
  const indexBytes = toNum(row["index_bytes"]);
  const freeBytes = toNum(row["free_bytes"]);
  const fragmentationPct = toNum(row["fragmentation_pct"]);
  const rowCount = toNum(row["row_count"]);

  let fragmentationScore = 0;
  if (fragmentationPct >= 50) fragmentationScore = 100;
  else if (fragmentationPct >= 30) fragmentationScore = 80;
  else if (fragmentationPct >= 10) fragmentationScore = 50;
  else if (fragmentationPct >= 5) fragmentationScore = 25;

  let sizeScore = 0;
  const freeMb = freeBytes / (1024 * 1024);
  if (freeMb >= 1000) sizeScore = 100;
  else if (freeMb >= 500) sizeScore = 70;
  else if (freeMb >= 100) sizeScore = 40;

  const riskScore = Math.round(fragmentationScore * 0.6 + sizeScore * 0.4);
  const recommendations: string[] = [];
  if (riskScore >= 60) {
    recommendations.push(
      `High fragmentation. Consider running OPTIMIZE TABLE \`${toStr(row["db_schema"])}\`.\`${toStr(row["table_name"])}\``,
    );
  }

  return {
    schema: toStr(row["db_schema"]),
    tableName: toStr(row["table_name"]),
    engine: toStr(row["engine"]),
    rowCount,
    dataMb: Math.round(dataBytes / 1024 / 1024),
    indexMb: Math.round(indexBytes / 1024 / 1024),
    freeMb: Math.round(freeBytes / 1024 / 1024),
    fragmentationPct,
    riskScore,
    riskLevel: riskFromScore(riskScore),
    recommendations,
  };
}

async function executeDetectBloatRisk(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { minSizeMb, schema, table } = DetectBloatRiskSchema.parse(params);
    const authCtx = getAuthContext();
    const restrictedScopes =
      authCtx !== undefined && hasResourceScopeRestrictions(authCtx.scopes)
        ? authCtx.scopes
        : undefined;
    const { schemaFilter, tableFilter, queryParams } =
      await resolveBloatFilters(adapter, schema, table, restrictedScopes);

    const minSizeParam = table ? 0 : minSizeMb * 1024 * 1024;
    queryParams.unshift(minSizeParam);

    const result = await adapter.executeReadQuery(
      `
      SELECT
        TABLE_SCHEMA AS db_schema,
        TABLE_NAME AS table_name,
        ENGINE AS engine,
        TABLE_ROWS AS row_count,
        DATA_LENGTH AS data_bytes,
        INDEX_LENGTH AS index_bytes,
        DATA_FREE AS free_bytes,
        (DATA_LENGTH + INDEX_LENGTH) AS total_used_bytes,
        CASE WHEN (DATA_LENGTH + INDEX_LENGTH + DATA_FREE) > 0
          THEN ROUND((DATA_FREE / (DATA_LENGTH + INDEX_LENGTH + DATA_FREE)) * 100, 2)
          ELSE 0
        END AS fragmentation_pct
      FROM information_schema.TABLES
      WHERE TABLE_TYPE = 'BASE TABLE'
        AND (DATA_LENGTH + INDEX_LENGTH) >= ?
        AND ${schemaFilter}
        AND ${tableFilter}
      ORDER BY DATA_FREE DESC
      LIMIT 50
    `,
      queryParams,
    );

    const rawRows =
      restrictedScopes !== undefined
        ? (result.rows ?? []).filter((r) =>
            isTableAllowedByAuthScope(
              restrictedScopes,
              toStr(r["db_schema"]),
              toStr(r["table_name"]),
            ),
          )
        : (result.rows ?? []);

    const tables = rawRows
      .map(scoreTableBloatRow)
      .sort((a, b) => b.riskScore - a.riskScore);
    const highRiskCount = tables.filter((t) => t.riskScore >= 60).length;
    const summary =
      highRiskCount === 0
        ? `No high-risk table bloat detected across ${String(tables.length)} tables`
        : `${String(highRiskCount)} table(s) at high fragmentation risk out of ${String(tables.length)} analyzed`;

    return withTokenEstimate({
      success: true,
      data: { tables, highRiskCount, totalAnalyzed: tables.length, summary },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function createDetectBloatRiskTool(
  adapter: MySQLAdapter,
): ToolDefinition {
  return {
    name: "mysql_detect_bloat_risk",
    title: "Detect Bloat Risk",
    description:
      "Scores tables by bloat/fragmentation risk using information_schema DATA_FREE vs DATA_LENGTH metrics. Returns per-table risk scores (0-100) with recommendations.",
    inputSchema: DetectBloatRiskSchemaBase,
    outputSchema: DetectBloatRiskOutputSchema,
    group: "performance",
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeDetectBloatRisk(adapter, params),
  };
}
