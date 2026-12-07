/**
 * MySQL Introspection - DDL Risk Patterns & Table Match Helpers
 */

export interface DdlRiskPattern {
  pattern: RegExp;
  category: string;
  riskLevel: "low" | "medium" | "high" | "critical";
  description: string;
  mitigation?: string;
  requiresDowntime: boolean;
  lockImpact: string;
}

/** Match an unqualified or schema-qualified table name cleanly (not substring suffix). */
export function matchesTableName(qualified: string, targetTable: string): boolean {
  return qualified === targetTable || qualified.endsWith(`.${targetTable}`);
}

export const DDL_RISK_PATTERNS: readonly DdlRiskPattern[] = [
  {
    pattern: /\bDROP\s+TABLE\b/i,
    category: "data_loss",
    riskLevel: "critical",
    description: "DROP TABLE permanently deletes the table and all its data",
    mitigation:
      "Back up the table first (mysql_schema_snapshot), verify no active references",
    requiresDowntime: false,
    lockImpact: "Exclusive metadata lock on the table",
  },
  {
    pattern: /\bTRUNCATE\b/i,
    category: "data_loss",
    riskLevel: "critical",
    description: "TRUNCATE removes all rows from the table",
    mitigation: "Verify you intend to delete all data, check CASCADE effects",
    requiresDowntime: false,
    lockImpact: "Exclusive metadata lock on the table",
  },
  {
    pattern: /\bDROP\s+COLUMN\b/i,
    category: "data_loss",
    riskLevel: "high",
    description: "DROP COLUMN permanently removes the column and its data",
    mitigation:
      "Back up the column data first, verify no application dependencies",
    requiresDowntime: true,
    lockImpact: "Requires table rebuild in most cases (ALGORITHM=COPY)",
  },
  {
    pattern: /\bMODIFY\s+COLUMN\b[^;]{0,2000}\bNOT\s+NULL\b/i,
    category: "constraint",
    riskLevel: "high",
    description:
      "Adding NOT NULL requires a full table scan to verify no NULL values exist",
    mitigation:
      "First check for NULLs: SELECT COUNT(*) FROM table WHERE column IS NULL",
    requiresDowntime: false,
    lockImpact: "Table scan during verification",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+(?:CONSTRAINT\b[^;]{0,500}\b)?FOREIGN\s+KEY\b/i,
    category: "constraint",
    riskLevel: "medium",
    description: "Adding a foreign key requires validating all existing rows",
    mitigation: "Ensure referenced rows exist before applying the constraint",
    requiresDowntime: false,
    lockImpact: "Shared locks on both tables",
  },
  {
    pattern: /\bCREATE\s+TABLE\b(?!\s+IF\s+NOT\s+EXISTS)/i,
    category: "schema_change",
    riskLevel: "low",
    description:
      "CREATE TABLE without IF NOT EXISTS will fail if the table already exists. Unsafe for idempotency.",
    mitigation:
      "Consider using CREATE TABLE IF NOT EXISTS to make the migration idempotent.",
    requiresDowntime: false,
    lockImpact: "Brief metadata lock",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+COLUMN\b/i,
    category: "schema_change",
    riskLevel: "low",
    description:
      "Adding a nullable column without a default is a metadata-only change (INSTANT in MySQL 8+)",
    requiresDowntime: false,
    lockImpact: "Metadata-only lock in MySQL 8+",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bADD\s+COLUMN\b[^;]{0,2000}\bDEFAULT\b/i,
    category: "schema_change",
    riskLevel: "medium",
    description:
      "Adding a column with a DEFAULT is INSTANT in MySQL 8+, but requires table rewrite in 5.7",
    mitigation: "Be cautious if running on MySQL 5.7 or older",
    requiresDowntime: false,
    lockImpact: "INSTANT in 8.0, requires rebuild in 5.7",
  },
  {
    pattern: /\bALTER\s+TABLE\b[^;]{0,2000}\bMODIFY\s+COLUMN\b/i,
    category: "schema_change",
    riskLevel: "high",
    description: "Changing column type requires rewriting the entire table",
    mitigation:
      "Consider using pt-online-schema-change or gh-ost for large tables",
    requiresDowntime: true,
    lockImpact: "Table copy (ALGORITHM=COPY) blocking writes",
  },
  {
    pattern: /\bCREATE\s+INDEX\b(?!\s+ALGORITHM=INPLACE)/i,
    category: "locking",
    riskLevel: "medium",
    description:
      "Index creation may block writes if not using INPLACE algorithm",
    mitigation: "Use ALGORITHM=INPLACE LOCK=NONE if supported",
    requiresDowntime: false,
    lockImpact: "May lock table for writes",
  },
  {
    pattern: /\bDROP\s+INDEX\b/i,
    category: "locking",
    riskLevel: "medium",
    description:
      "DROP INDEX blocks briefly. May degrade query performance significantly",
    mitigation: "Verify no critical queries depend on the index",
    requiresDowntime: false,
    lockImpact: "Exclusive metadata lock (brief)",
  },
  {
    pattern: /\bRENAME\s+(?:TABLE|TO)\b/i,
    category: "breaking_change",
    riskLevel: "high",
    description:
      "Renaming a table will break any application queries referencing the old name",
    requiresDowntime: false,
    lockImpact: "Exclusive metadata lock (brief)",
  },
  {
    pattern: /\bDROP\s+DATABASE\b/i,
    category: "data_loss",
    riskLevel: "critical",
    description: "DROP DATABASE deletes the schema and ALL objects within it",
    mitigation: "Verify intent and back up critical data",
    requiresDowntime: false,
    lockImpact: "Exclusive metadata lock on all objects",
  },
];
