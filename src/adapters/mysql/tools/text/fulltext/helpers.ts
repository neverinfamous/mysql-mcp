import { ValidationError } from "../../../../../types/index.js";
import { isRecord, toFiniteNumber } from "../../../../../utils/type-guards.js";
import { escapeIdentifier, escapeQualifiedTable, validateIdentifier, validateQualifiedIdentifier } from "../../../../../utils/validators.js";
import { logger } from "../../../../../utils/logger.js";
import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import { sanitizeFulltextQuery } from "../fulltext-helpers.js";

/**
 * Check if an error is a MySQL duplicate key name error (ER_DUP_KEYNAME, code 1061)
 */
export function isDuplicateKeyError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      (isRecord(err) && err["errno"] === 1061) ||
      err.message.includes("Duplicate key name")
    );
  }
  return false;
}

/**
 * Check if an error is a MySQL can't drop key error (ER_CANT_DROP_FIELD_OR_KEY, code 1091)
 */
export function isCantDropKeyError(err: unknown): boolean {
  if (err instanceof Error) {
    return (
      (isRecord(err) && err["errno"] === 1091) ||
      err.message.includes("check that column/key exists")
    );
  }
  return false;
}

/**
 * Truncate string values in rows to maxLength if specified
 */
export function truncateRowValues(
  rows: Record<string, unknown>[],
  columns: string[],
  maxLength?: number,
): Record<string, unknown>[] {
  if (maxLength === undefined || maxLength === null || maxLength <= 0)
    return rows;
  return rows.map((row) => {
    const truncated = { ...row };
    for (const col of columns) {
      const val = truncated[col];
      if (typeof val === "string" && val.length > maxLength) {
        truncated[col] = val.substring(0, maxLength) + "...";
      }
    }
    return truncated;
  });
}

/** Decode base64 pagination cursor offset. */
export function parseFulltextCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const cursorData: unknown = JSON.parse(
      Buffer.from(cursor, "base64").toString("utf8"),
    );
    if (!isRecord(cursorData)) {
      throw new ValidationError("Invalid cursor format");
    }
    const rawOffset = cursorData["offset"];
    if (rawOffset === undefined) {
      return 0;
    }
    if (
      typeof rawOffset !== "number" ||
      !Number.isSafeInteger(rawOffset) ||
      rawOffset < 0
    ) {
      throw new ValidationError("Invalid cursor offset");
    }
    return rawOffset;
  } catch {
    throw new ValidationError("Invalid cursor format", undefined, {
      suggestion: "Use the nextCursor value returned from a previous query.",
    });
  }
}

/** Collect total count and per-column facet counts with warning reporting. */
export async function collectFulltextFacets(
  adapter: MySQLAdapter,
  table: string,
  columns: string[],
  matchClause: string,
  matchModeModifier: string,
  sanitizedQuery: string,
  fallbackCount: number,
  omitEmptyFacets = false,
): Promise<{
  facets?: Record<string, number>;
  warnings?: string[];
  totalCount: number;
}> {
  let totalCount = fallbackCount;
  const facetCounts: Record<string, number> = {};
  const warnings: string[] = [];

  const escapedTable = escapeQualifiedTable(table);
  const countSql = `WITH cte AS (SELECT COUNT(*) AS cnt FROM ${escapedTable} WHERE ${matchClause}) SELECT * FROM cte`;

  await Promise.all([
    adapter.executeReadQuery(countSql, [sanitizedQuery]).then(
      (countResult) => {
        totalCount = toFiniteNumber(countResult.rows?.[0]?.["cnt"]) ?? fallbackCount;
      },
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn("FULLTEXT facet count query failed; falling back to page count", {
          table,
          error: msg,
        });
        warnings.push(`Facet total count fell back to page length: ${msg}`);
      },
    ),
    ...columns.map(async (col) => {
      const safeCol = escapeIdentifier(col);
      const facetSql = `WITH cte AS (SELECT COUNT(*) AS cnt FROM ${escapedTable} WHERE MATCH(\`${safeCol}\`) AGAINST(? ${matchModeModifier})) SELECT * FROM cte`;
      try {
        const facetResult = await adapter.executeReadQuery(facetSql, [sanitizedQuery]);
        facetCounts[col] = toFiniteNumber(facetResult.rows?.[0]?.["cnt"]) ?? 0;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("FULLTEXT index") || msg.includes("ER_FT_MATCHING_KEY_NOT_FOUND")) {
          warnings.push(`Facet skipped for '${col}': Requires individual FULLTEXT index`);
        } else {
          throw err;
        }
      }
    }),
  ]);

  const facets: Record<string, number> | undefined =
    omitEmptyFacets && Object.keys(facetCounts).length === 0
      ? undefined
      : { ...facetCounts, total: totalCount };

  return {
    ...(facets !== undefined ? { facets } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    totalCount,
  };
}

/** Map MySQL FULLTEXT search execution errors to ValidationError responses. */
export function formatFulltextSearchError(
  error: unknown,
  table: string,
  query: string,
): ReturnType<typeof formatHandlerErrorResponse> {
  const msg = error instanceof Error ? error.message : String(error);
  if (msg.includes("Unknown column")) {
    return formatHandlerErrorResponse(
      new ValidationError(`One or more columns specified do not exist in table '${table}'`, undefined, {
        suggestion: "Check the table schema using mysql_describe_table to see available columns.",
      }),
    );
  }
  if (msg.includes("does not exist") || msg.includes("doesn't exist")) {
    return formatHandlerErrorResponse(
      new ValidationError(`Table '${table}' does not exist`, undefined, {
        suggestion: "Table or collection does not exist. Run mysql_list_tables or mysql_doc_list_collections to see available objects.",
      }),
    );
  }
  if (msg.includes("Can't find FULLTEXT index matching the column list")) {
    return formatHandlerErrorResponse(
      new ValidationError("No FULLTEXT index found for the specified columns", undefined, {
        suggestion: "Ensure that a FULLTEXT index exists on the exact combination of columns specified.",
      }),
    );
  }
  if (msg.includes("syntax error, unexpected")) {
    return formatHandlerErrorResponse(new ValidationError(`Invalid search syntax: ${query}`));
  }
  return formatHandlerErrorResponse(error);
}

/** Shared execution pipeline for FULLTEXT natural, boolean, and expansion searches. */
export async function executeFulltextQuery(
  adapter: MySQLAdapter,
  options: {
    table: string;
    columns: string[];
    query: string;
    matchModeModifier: string;
    maxLength: number | undefined;
    limit: number | undefined;
    defaultLimit: number;
    includeFacets: boolean;
    cursor: string | undefined;
    omitEmptyFacets?: boolean;
  },
): Promise<unknown> {
  const {
    table,
    columns,
    query,
    matchModeModifier,
    maxLength,
    limit,
    defaultLimit,
    includeFacets,
    cursor,
    omitEmptyFacets = false,
  } = options;

  validateQualifiedIdentifier(table, "table");
  for (const col of columns) {
    validateIdentifier(col, "column");
  }

  const sanitizedQuery = sanitizeFulltextQuery(query);
  if (!sanitizedQuery) {
    return withTokenEstimate({ success: true, data: { rows: [], count: 0 } });
  }

  const offset = parseFulltextCursor(cursor);
  const columnList = columns.map((c) => `\`${escapeIdentifier(c)}\``).join(", ");
  const matchClause = `MATCH(${columnList}) AGAINST(? ${matchModeModifier})`;

  let sql = `WITH cte AS (SELECT *, ${matchClause} as relevance FROM ${escapeQualifiedTable(table)} WHERE ${matchClause}) SELECT * FROM cte ORDER BY relevance DESC`;
  const finalLimit = limit !== undefined && limit > 0 ? limit : defaultLimit;
  sql += ` LIMIT ${Math.floor(finalLimit)}`;
  if (offset > 0) sql += ` OFFSET ${offset}`;

  try {
    const result = await adapter.executeReadQuery(sql, [sanitizedQuery, sanitizedQuery]);
    const data = truncateRowValues(result.rows ?? [], columns, maxLength ?? 250);
    const nextCursor =
      data.length === finalLimit
        ? Buffer.from(JSON.stringify({ offset: offset + finalLimit })).toString("base64")
        : undefined;

    const facetInfo =
      includeFacets && data.length > 0
        ? await collectFulltextFacets(
            adapter,
            table,
            columns,
            matchClause,
            matchModeModifier,
            sanitizedQuery,
            data.length,
            omitEmptyFacets,
          )
        : { totalCount: data.length };

    return withTokenEstimate({
      success: true,
      data: {
        rows: data,
        count: includeFacets ? facetInfo.totalCount : data.length,
        ...(nextCursor ? { nextCursor } : {}),
        ...(facetInfo.facets ? { facets: facetInfo.facets } : {}),
        ...(facetInfo.warnings ? { warnings: facetInfo.warnings } : {}),
      },
    });
  } catch (error) {
    return formatFulltextSearchError(error, table, query);
  }
}
