/**
 * MySQL Partitioning Tools - Shared Validation & Error Mapping Helpers
 */

import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import { stripErrorPrefix } from "../core/error-helpers.js";
import { escapeSinglePercent, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  escapeIdentifier,
  validateIdentifier,
} from "../../../../utils/validators.js";
import { ValidationError } from "../../../../types/modules/errors.js";
import { estimateObjectBytes } from "../../../../utils/tokens.js";

const DANGEROUS_PARTITION_VALUE_RE =
  /(?:;|--|\/\*|\*\/|#|`|\bDATA\s+DIRECTORY\b|\bINDEX\s+DIRECTORY\b|\bNODEGROUP\b|\bTABLESPACE\b|\bCOMMENT\b|\bENGINE\b|\bPARTITION\b|\bALTER\b|\bDROP\b|\bCREATE\b|\bSELECT\b|\bUNION\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bINTO\s+(?:OUTFILE|DUMPFILE)\b)/i;

const SAFE_EXPRESSION_BODY_RE = /^[a-zA-Z0-9_.,\s():+-]+$/;
const SAFE_PARTITION_KEYWORD_RE =
  /^(?:MAXVALUE|DEFAULT|NULL|TO_DAYS|TO_SECONDS|YEAR|MONTH|UNIX_TIMESTAMP)$/i;

export function buildTokenResponse<T extends Record<string, unknown>>(
  payload: T,
): T & { metrics: { tokenEstimate: number } } {
  const tokenEstimate = Math.ceil(estimateObjectBytes(payload) / 4);
  return { ...payload, metrics: { tokenEstimate } };
}

export function buildValidationFailure(error: string): {
  success: false;
  error: string;
  code: string;
  category: string;
  recoverable: boolean;
  metrics: { tokenEstimate: number };
} {
  return buildTokenResponse({
    success: false as const,
    error: escapeSinglePercent(sanitizeLogText(error)),
    code: "VALIDATION_ERROR",
    category: "validation",
    recoverable: false,
  });
}

function consumePartitionSingleQuote(raw: string, startQuoteIdx: number): number {
  for (let i = startQuoteIdx + 1; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        throw new ValidationError("Unterminated escape sequence in partition value");
      }
      i += 1;
      continue;
    }
    if (ch !== "'") continue;
    if (raw.charAt(i + 1) === "'") {
      i += 1;
      continue;
    }
    return i;
  }
  throw new ValidationError("Unterminated string literal in partition value");
}

function stripQuotedPartitionStrings(raw: string): string {
  let out = "";
  let parenDepth = 0;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charAt(i);
    if (ch === "'") {
      out += "  ";
      i = consumePartitionSingleQuote(raw, i);
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth < 0) {
        throw new ValidationError("Unbalanced closing parenthesis in partition value");
      }
    }
    out += ch;
  }

  if (parenDepth !== 0) {
    throw new ValidationError("Unbalanced parentheses in partition value");
  }
  return out;
}

export function validatePartitionValue(
  value: string,
  partitionType: string,
): void {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ValidationError("Partition value cannot be empty");
  }
  if (trimmed.includes("\0") || DANGEROUS_PARTITION_VALUE_RE.test(trimmed)) {
    throw new ValidationError("Partition value contains disallowed SQL tokens");
  }

  if (partitionType === "HASH" || partitionType === "KEY") {
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new ValidationError(
        `${partitionType} partition count must be a positive integer`,
      );
    }
    return;
  }

  const stripped = stripQuotedPartitionStrings(trimmed);
  if (stripped.trim() !== "" && !SAFE_EXPRESSION_BODY_RE.test(stripped)) {
    throw new ValidationError("Partition value contains unsupported characters");
  }

  const words = stripped.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) ?? [];
  for (const word of words) {
    if (!SAFE_PARTITION_KEYWORD_RE.test(word)) {
      throw new ValidationError(
        `Unsupported identifier or keyword '${word}' in partition value`,
      );
    }
  }
}

export async function verifyPartitionTarget(
  adapter: MySQLAdapter,
  table: string,
  database?: string,
  includePartitionMethod = false,
): Promise<
  | {
      ok: true;
      tableRef: string;
      dbFilter: string;
      checkParams: string[];
      partitionMethod?: string;
    }
  | { ok: false; errorResponse: unknown }
> {
  validateIdentifier(table, "table");
  const hasDatabase = database !== undefined && database !== "";
  if (hasDatabase) {
    validateIdentifier(database, "database");
  }

  const dbFilter = hasDatabase ? "?" : "DATABASE()";
  const checkParams = hasDatabase ? [database, table] : [table];
  const tableQuery = includePartitionMethod
    ? `SELECT t.TABLE_NAME, (SELECT p.PARTITION_METHOD FROM information_schema.PARTITIONS p WHERE p.TABLE_SCHEMA = t.TABLE_SCHEMA AND p.TABLE_NAME = t.TABLE_NAME LIMIT 1) AS PARTITION_METHOD FROM information_schema.TABLES t WHERE t.TABLE_SCHEMA = ${dbFilter} AND t.TABLE_NAME = ?`
    : `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ${dbFilter} AND TABLE_NAME = ?`;

  const [dbCheck, tableCheck] = await Promise.all([
    hasDatabase
      ? adapter.executeReadQuery(
          "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?",
          [database],
        )
      : Promise.resolve(null),
    adapter.executeReadQuery(tableQuery, checkParams),
  ]);

  if (hasDatabase && (!dbCheck?.rows || dbCheck.rows.length === 0)) {
    return {
      ok: false,
      errorResponse: buildValidationFailure(`Database '${database}' does not exist`),
    };
  }
  const firstRow = tableCheck.rows?.[0];
  if (!firstRow) {
    return {
      ok: false,
      errorResponse: buildValidationFailure(`Table '${table}' does not exist`),
    };
  }

  const tableRef = database
    ? `\`${escapeIdentifier(database)}\`.\`${escapeIdentifier(table)}\``
    : `\`${escapeIdentifier(table)}\``;

  let partitionMethod: string | undefined;
  if (includePartitionMethod) {
    const rawMethod = firstRow["PARTITION_METHOD"] ?? firstRow["partition_method"];
    partitionMethod = typeof rawMethod === "string" ? rawMethod.toUpperCase() : "RANGE";
  }

  return {
    ok: true,
    tableRef,
    dbFilter,
    checkParams,
    ...(partitionMethod !== undefined ? { partitionMethod } : {}),
  };
}

export async function resolveExistingPartitionMethod(
  adapter: MySQLAdapter,
  dbFilter: string,
  checkParams: string[],
): Promise<string> {
  const typeResult = await adapter.executeReadQuery(
    `SELECT PARTITION_METHOD FROM information_schema.PARTITIONS WHERE TABLE_SCHEMA = ${dbFilter} AND TABLE_NAME = ? LIMIT 1`,
    checkParams,
  );
  const row = typeResult.rows?.[0];
  const method = row?.["PARTITION_METHOD"] ?? row?.["partition_method"];
  return typeof method === "string" ? method.toUpperCase() : "RANGE";
}

export function mapPartitionDdlError(
  error: unknown,
  table: string,
  opts?: { partitionLabel?: string; listErrorMessage?: string; dupErrorMessage?: string },
): ReturnType<typeof buildValidationFailure> | null {
  const msg = error instanceof Error ? error.message : String(error);
  const cleanMsg = stripErrorPrefix(msg);

  const staticMappings: [string, string][] = [
    ["is not BASE TABLE", `Table '${table}' is a view, not a base table`],
    ["not partitioned", `Table '${table}' is not partitioned`],
    [
      "MAXVALUE",
      "Cannot add RANGE partition — existing MAXVALUE partition must be reorganized first using mysql_reorganize_partition",
    ],
    ["Multiple definition", "Partition value(s) already exist in another partition"],
    [
      "Duplicate partition name",
      opts?.dupErrorMessage ?? `Partition '${opts?.partitionLabel ?? ""}' already exists`,
    ],
    [
      "strictly increasing",
      "VALUES LESS THAN value must be strictly increasing for each partition",
    ],
    [
      "column lists for partitioning",
      "Inconsistency in usage of column lists for partitioning (check your VALUES syntax)",
    ],
    ["Cannot remove all partitions", "Cannot remove all partitions, use DROP TABLE instead"],
    ["each partition must be defined", `Mismatched partition type: ${cleanMsg}`],
  ];

  for (const [needle, responseMsg] of staticMappings) {
    if (msg.includes(needle)) {
      return buildValidationFailure(responseMsg);
    }
  }
  if (
    msg.includes("Error in list of partitions") ||
    msg.includes("Unknown partition")
  ) {
    return buildValidationFailure(
      opts?.listErrorMessage ??
        `Partition '${opts?.partitionLabel ?? ""}' does not exist on table '${table}'`,
    );
  }
  if (
    msg.includes("Only RANGE PARTITIONING can use VALUES LESS THAN") ||
    msg.includes("Only LIST PARTITIONING can use VALUES IN")
  ) {
    return buildValidationFailure(`Mismatched partition type: ${cleanMsg}`);
  }
  if (
    msg.toLowerCase().includes("syntax") ||
    msg.toLowerCase().includes("parse error")
  ) {
    return buildValidationFailure(
      "SQL syntax error in partition values (check your VALUES syntax)",
    );
  }
  return null;
}
