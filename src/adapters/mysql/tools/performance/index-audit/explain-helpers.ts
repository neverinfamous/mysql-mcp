import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import { progressFactory, type ProgressToken } from "../../../../../progress/index.js";
import type { IndexFinding } from "./types.js";
import { isRecord } from "../../../../../utils/type-guards.js";
import {
  escapeIdentifier,
  escapeQualifiedTable,
  parseQualifiedTable,
} from "../../../../../utils/validators.js";
import { mapWithConcurrency, MAX_AUDIT_CONCURRENCY } from "./helpers.js";

interface TableAccess {
  table: string;
  access: string;
  keys: string[];
}

interface FilterColumn {
  table: string;
  col: string;
}

const BACKTICK_IDENT_RE = /`([^`]+)`/g;
const CONDITION_SPLIT_RE = /[^`a-zA-Z0-9_.]+/;

function collectConditionFilters(
  cond: string,
  tableName: string,
  filterColumns: FilterColumn[],
): void {
  const parts = cond.split(CONDITION_SPLIT_RE);
  const backticked: string[] = [];
  for (const part of parts) {
    if (!part.includes("`")) continue;
    backticked.length = 0;
    BACKTICK_IDENT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = BACKTICK_IDENT_RE.exec(part)) !== null) {
      if (m[1] !== undefined) backticked.push(m[1]);
    }
    if (backticked.length > 0) {
      const col = backticked[backticked.length - 1] ?? "";
      const table = backticked.length > 1 ? (backticked[backticked.length - 2] ?? tableName) : tableName;
      if (col && table === tableName) {
        filterColumns.push({ table, col });
      }
    }
  }
}

function walkExplainNode(
  n: unknown,
  tableAccesses: TableAccess[],
  filterColumns: FilterColumn[],
): void {
  if (!isRecord(n)) return;

  if (typeof n["table_name"] === "string") {
    const keys: string[] = [];
    const keyArray = Array.isArray(n["used_key_parts"])
      ? n["used_key_parts"]
      : Array.isArray(n["key_columns"])
        ? n["key_columns"]
        : [];
    for (const k of keyArray) {
      if (typeof k === "string") keys.push(k);
    }
    tableAccesses.push({
      table: n["table_name"],
      access: typeof n["access_type"] === "string" ? n["access_type"] : "ALL",
      keys,
    });
  }

  if (Array.isArray(n["filter_columns"])) {
    for (const f of n["filter_columns"]) {
      if (typeof f === "string") {
        const parts = f.split(".");
        const col = parts[parts.length - 1]?.replace(/`/g, "") ?? "";
        const tbl =
          (parts.length > 1 ? parts[parts.length - 2] : "")?.replace(
            /`/g,
            "",
          ) ?? "";
        if (col) filterColumns.push({ table: tbl, col });
      }
    }
  }

  const cond =
    typeof n["attached_condition"] === "string"
      ? n["attached_condition"]
      : typeof n["attached_pushed_condition"] === "string"
        ? n["attached_pushed_condition"]
        : undefined;
  if (cond && typeof n["table_name"] === "string") {
    collectConditionFilters(cond, n["table_name"], filterColumns);
  }

  for (const key in n) {
    const child: unknown = n[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        walkExplainNode(item, tableAccesses, filterColumns);
      }
    } else if (isRecord(child)) {
      walkExplainNode(child, tableAccesses, filterColumns);
    }
  }
}

function buildExplainFindings(
  tableAccesses: TableAccess[],
  filterColumns: FilterColumn[],
): IndexFinding[] {
  const findings: IndexFinding[] = [];
  const sharedFilters: string[] = [];
  const filtersByTable = new Map<string, string[]>();
  for (const f of filterColumns) {
    if (!f.table) {
      sharedFilters.push(f.col);
    } else {
      let cols = filtersByTable.get(f.table);
      if (!cols) {
        cols = [];
        filtersByTable.set(f.table, cols);
      }
      cols.push(f.col);
    }
  }

  for (const access of tableAccesses) {
    const uniqueFilters = new Set<string>(sharedFilters);
    const tableCols = filtersByTable.get(access.table);
    if (tableCols) {
      for (const col of tableCols) uniqueFilters.add(col);
    }
    const keySet = new Set(access.keys);
    const missingFilters: string[] = [];
    for (const c of uniqueFilters) {
      if (!keySet.has(c)) missingFilters.push(c);
    }

    if (missingFilters.length > 0) {
      if (access.access === "table" || access.access === "ALL") {
        const bareTable = parseQualifiedTable(access.table).table;
        const idxName = `idx_${bareTable}_${missingFilters.join("_")}`
          .replace(/[^a-zA-Z0-9_]/g, "_")
          .slice(0, 64);
        findings.push({
          type: "composite",
          severity: "warning",
          table: access.table,
          columns: missingFilters,
          rationale: `Query caused a full table scan on \`${access.table}\`. Filters found on columns: ${missingFilters.join(", ")}.`,
          suggestion:
            "Consider creating a composite index on the filtered columns to avoid full table scans.",
          createStatement: `CREATE INDEX \`${escapeIdentifier(idxName)}\` ON ${escapeQualifiedTable(access.table)}(${missingFilters.map((c) => `\`${escapeIdentifier(c)}\``).join(", ")});`,
        });
      } else if (access.keys.length > 0) {
        const compositeCols = [...access.keys, ...missingFilters];
        const bareTable = parseQualifiedTable(access.table).table;
        const idxName = `idx_${bareTable}_${compositeCols.join("_")}`
          .replace(/[^a-zA-Z0-9_]/g, "_")
          .slice(0, 64);
        findings.push({
          type: "composite",
          severity: "info",
          table: access.table,
          columns: compositeCols,
          rationale: `Query uses index on \`${access.table}\` (${access.keys.join(", ")}) but applies additional filters on: ${missingFilters.join(", ")}.`,
          suggestion:
            "Consider creating a composite index to cover all filtered columns and improve performance.",
          createStatement: `CREATE INDEX \`${escapeIdentifier(idxName)}\` ON ${escapeQualifiedTable(access.table)}(${compositeCols.map((c) => `\`${escapeIdentifier(c)}\``).join(", ")});`,
        });
      }
    } else if (access.access === "table" || access.access === "ALL") {
      findings.push({
        type: "composite",
        severity: "info",
        table: access.table,
        rationale: `Query caused a full table scan on \`${access.table}\` but no explicit filter columns were extracted.`,
        suggestion:
          "Review the query's WHERE/JOIN clauses on this table and consider indexing those columns.",
      });
    }
  }
  return findings;
}

/**
 * Check 4: EXPLAIN-based composite/covering index analysis
 */
export async function analyzeQueriesWithExplain(
  adapter: MySQLAdapter,
  queries: string[],
  progressToken?: ProgressToken,
): Promise<IndexFinding[]> {
  const reporter = progressFactory.create(progressToken);
  const perQueryFindings = await mapWithConcurrency(
    queries,
    MAX_AUDIT_CONCURRENCY,
    async (query, i): Promise<IndexFinding[]> => {
      if (query) {
        reporter?.progress(
          i,
          queries.length,
          `Analyzing query ${i + 1}/${queries.length}`,
        );
      }
      if (!query) return [];

      const cleanQuery = query.replace(/^\s*EXPLAIN\s+(?:FORMAT=JSON\s+)?/i, "");
      if (!/^\s*SELECT\b/i.test(cleanQuery)) return [];

      const explainResult = await adapter.executeReadQuery(
        `EXPLAIN FORMAT=JSON ${cleanQuery}`,
      );
      const explainRaw = explainResult.rows?.[0]?.["EXPLAIN"];
      if (typeof explainRaw !== "string") return [];

      const parsedExplain: unknown = JSON.parse(explainRaw);
      const tableAccesses: TableAccess[] = [];
      const filterColumns: FilterColumn[] = [];
      walkExplainNode(parsedExplain, tableAccesses, filterColumns);
      return buildExplainFindings(tableAccesses, filterColumns);
    },
  );

  return perQueryFindings.flat();
}
