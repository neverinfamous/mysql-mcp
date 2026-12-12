import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type { ColumnInfo } from "../../../../types/index.js";
import { ExtensionNotAvailableError, ValidationError } from "../../../../types/modules/errors.js";
import { logger } from "../../../../utils/logger.js";
import { validateQualifiedIdentifier } from "../../../../utils/validators.js";

/**
 * Get MySQL server version
 */
export async function getServerVersion(adapter: MySQLAdapter): Promise<{ major: number; minor: number; patch: number; raw: string }> {
  // Use the cached version from the health check rather than executing SHOW VARIABLES
  // which causes ProxySQL hostgroup locking errors during vector queries.
  const health = await adapter.getHealth();
  let rawVersion = health.version || "0.0.0";

  // Fallback if version is somehow undefined in health (unlikely)
  if (rawVersion === "0.0.0") {
    try {
       const result = await adapter.executeReadQuery("(SELECT VERSION() as version)");
       if (result?.rows && result.rows.length > 0) {
         const val = result.rows[0]?.['version'];
         rawVersion = typeof val === 'string' ? val : "0.0.0";
       }
    } catch (err: unknown) {
       logger.warn("Fallback SELECT VERSION() failed while resolving server version", {
         error: err instanceof Error ? err.message : String(err),
       });
    }
  }

  const baseStr = rawVersion.split("-")[0] || "0.0.0";
  const parts = baseStr.split(".");
  return {
    major: parseInt(parts[0] || "0", 10),
    minor: parseInt(parts[1] || "0", 10),
    patch: parseInt(parts[2] || "0", 10),
    raw: rawVersion,
  };
}

/**
 * Ensures MySQL version is 9.0+
 */
export async function ensureVectorSupport(adapter: MySQLAdapter): Promise<void> {
  const version = await getServerVersion(adapter);
  if (version.major < 9) {
    throw new ExtensionNotAvailableError(
      `MySQL 9.0+ is required for vector operations (current: ${version.raw})`
    );
  }
}

/**
 * Ensures MySQL version is 9.1+ (required for VECTOR INDEX)
 */
export async function ensureVectorIndexSupport(adapter: MySQLAdapter): Promise<void> {
  const version = await getServerVersion(adapter);
  if (version.major < 9 || (version.major === 9 && version.minor < 1)) {
    throw new ExtensionNotAvailableError(
      `MySQL 9.1+ is required for VECTOR INDEX (current: ${version.raw})`
    );
  }
}

/**
 * Formats a number array into a MySQL STRING_TO_VECTOR compatible string
 */
export function formatVector(vector: number[]): string {
  for (const val of vector) {
    if (!Number.isFinite(val)) {
      throw new ValidationError("Vector elements must be finite numbers");
    }
  }
  return `[${vector.join(",")}]`;
}

/**
 * Parses a MySQL VECTOR_TO_STRING output back into a number array
 */
export function parseVector(vectorStr: string): number[] {
  if (!vectorStr || !vectorStr.startsWith("[") || !vectorStr.endsWith("]")) {
    throw new ValidationError("Invalid vector format returned from database");
  }
  
  const content = vectorStr.slice(1, -1).trim();
  if (!content) return [];
  
  return content.split(",").map((num) => {
    const parsed = parseFloat(num.trim());
    if (isNaN(parsed)) throw new ValidationError("Invalid number in vector string");
    return parsed;
  });
}

/**
 * Strip backticks from a bare or schema-qualified identifier; callers must still validate and escape before SQL interpolation.
 */
export function sanitizeIdentifier(id: string): string {
  return id
    .split(".")
    .map((part) => part.replace(/`/g, ""))
    .join(".");
}

/**
 * Resolve vector column name along with the table's column metadata so callers avoid duplicate describeTable calls.
 */
export async function resolveVectorColumnWithMeta(
  adapter: MySQLAdapter,
  table: string,
  providedColumn?: string,
): Promise<{ columnName: string; columns: ColumnInfo[] }> {
  const sanitizedTable = sanitizeIdentifier(table);
  validateQualifiedIdentifier(sanitizedTable, "table");

  // Use cached describeTable instead of raw SHOW COLUMNS to avoid ProxySQL multiplexing locks
  const tableInfo = await adapter.describeTable(sanitizedTable);

  const columns = tableInfo.columns;
  if (!columns || columns.length === 0) {
    throw new ValidationError(`Table '${sanitizedTable}' has no columns.`);
  }

  if (providedColumn) {
    const colInfo = columns.find(col => col.name.toLowerCase() === providedColumn.toLowerCase());
    if (!colInfo) {
      throw new ValidationError(`Column '${providedColumn}' does not exist in table '${sanitizedTable}'.`);
    }
    const type = colInfo.type;
    if (typeof type !== 'string' || !type.toLowerCase().startsWith('vector')) {
      throw new ValidationError(`Column '${providedColumn}' is not a VECTOR column (found type: ${type}).`);
    }
    return { columnName: colInfo.name, columns };
  }

  const vectorColumns = columns.filter(col =>
    col.type === 'vector' || (typeof col.type === 'string' && col.type.toLowerCase().startsWith('vector'))
  );

  if (vectorColumns.length === 0) {
    throw new ValidationError(`No VECTOR column found in table '${sanitizedTable}'. Please specify the column parameter.`);
  }

  if (vectorColumns.length > 1) {
    throw new ValidationError(`Multiple VECTOR columns found in table '${sanitizedTable}'. Please specify the column parameter explicitly.`);
  }

  const firstColumn = vectorColumns[0];
  const columnName = firstColumn ? firstColumn.name : undefined;
  if (typeof columnName !== 'string') {
    throw new ValidationError(`No VECTOR column found in table '${sanitizedTable}'. Please specify the column parameter.`);
  }
  return { columnName, columns };
}

/**
 * Resolves the vector column if it is omitted
 */
export async function resolveVectorColumn(adapter: MySQLAdapter, table: string, providedColumn?: string): Promise<string> {
  const { columnName } = await resolveVectorColumnWithMeta(adapter, table, providedColumn);
  return columnName;
}
