import { z } from "zod";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
  MySQLMcpError,
  ErrorCategory,
} from "../../../../types/index.js";
import {
  IDENTIFIER_RE,
  escapeTableRef,
} from "./helpers.js";
import {
  CreateDocIndexSchema,
  CreateDocIndexSchemaBase,
  CreateDocIndexOutputSchema,
} from "../../schemas/index.js";
import { WRITE } from "../../../../utils/annotations.js";
import { validateIdentifier } from "../../../../utils/validators.js";

const SINGLE_TYPE_RE =
  /^(?:TINYINT|SMALLINT|MEDIUMINT|INT|INTEGER|BIGINT|FLOAT|DOUBLE|DECIMAL|CHAR|VARCHAR|DATE|DATETIME|TIMESTAMP|TIME|YEAR|TEXT|STRING|BOOLEAN|JSON|BINARY|VARBINARY)(?:\(\d+(?:,\s*\d+)?\))?$/i;

function buildGeneratedColumnSpec(
  field: { path: string; type: string; required?: boolean | undefined },
): { colName: string; addClause: string } {
  const cleanPath = field.path.replace(/^\$\.?/, "");
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(cleanPath)) {
    throw new ValidationError(
      `Invalid field path: "${field.path}". Paths must contain only valid dot-separated identifier segments.`,
    );
  }
  const trimmedType = field.type.trim();
  if (!SINGLE_TYPE_RE.test(trimmedType)) {
    throw new ValidationError(
      `Invalid field type: "${field.type}". Type must be a single valid MySQL column data type.`,
    );
  }
  const colName = `_idx_${cleanPath.replace(/\./g, "_")}`;
  validateIdentifier(colName, "column");
  const typeUpper = trimmedType.toUpperCase();
  const cast =
    typeUpper === "TEXT" || typeUpper === "STRING" || typeUpper === "VARCHAR"
      ? "VARCHAR(255)"
      : typeUpper.replace(/^(TEXT|STRING)\(/, "VARCHAR(");
  const nullability = field.required ? " NOT NULL" : "";
  return {
    colName,
    addClause: `ADD COLUMN \`${colName}\` ${cast} GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(doc, '$.${cleanPath}'))) STORED${nullability}`,
  };
}

async function addGeneratedIndexColumn(
  adapter: MySQLAdapter,
  tableRef: string,
  addClause: string,
): Promise<void> {
  try {
    await adapter.executeQuery(`ALTER TABLE ${tableRef} ${addClause}`);
  } catch (colError: unknown) {
    const colMessage =
      colError instanceof Error ? colError.message : String(colError);
    if (!colMessage.toLowerCase().includes("duplicate column")) {
      throw colError;
    }
    // Ignore duplicate column and reuse the existing one
  }
}

async function ensureGeneratedIndexColumns(
  adapter: MySQLAdapter,
  tableRef: string,
  specs: readonly { colName: string; addClause: string }[],
): Promise<void> {
  if (specs.length === 0) return;
  try {
    const clauses = specs.map((s) => s.addClause).join(", ");
    await adapter.executeQuery(`ALTER TABLE ${tableRef} ${clauses}`);
  } catch (colError: unknown) {
    const colMessage =
      colError instanceof Error ? colError.message : String(colError);
    if (!colMessage.toLowerCase().includes("duplicate column")) {
      throw colError;
    }
    if (specs.length > 1) {
      await specs.reduce(
        (chain, spec) =>
          chain.then(() => addGeneratedIndexColumn(adapter, tableRef, spec.addClause)),
        Promise.resolve(),
      );
    }
  }
}

async function handleCreateDocIndex(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  let collection: string | undefined;
  let name: string | undefined;
  try {
    const parsed = CreateDocIndexSchema.parse(params);
    collection = parsed.collection;
    name = parsed.name;
    const { schema, fields, unique } = parsed;
    if (!IDENTIFIER_RE.test(collection))
      throw new ValidationError("Invalid collection name");
    if (schema && !IDENTIFIER_RE.test(schema))
      throw new ValidationError("Invalid schema name");
    if (!IDENTIFIER_RE.test(name))
      throw new ValidationError("Invalid index name");

    const tableRef = escapeTableRef(collection, schema);
    const columnSpecs = fields.map((field) => buildGeneratedColumnSpec(field));
    await ensureGeneratedIndexColumns(adapter, tableRef, columnSpecs);

    const cols = columnSpecs.map((s) => `\`${s.colName}\``).join(", ");
    const uniqueClause = unique ? "UNIQUE " : "";
    await adapter.executeQuery(
      `CREATE ${uniqueClause}INDEX \`${name}\` ON ${tableRef} (${cols})`,
    );

    adapter.clearSchemaCache();
    return withTokenEstimate({ success: true, data: { index: name } });
  } catch (error: unknown) {
    if (error instanceof z.ZodError) {
      return formatHandlerErrorResponse(error);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.toLowerCase().includes("duplicate column") ||
      message.toLowerCase().includes("duplicate key")
    ) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(
          `Index '${name ?? "unknown"}' or its generated columns already exist on '${collection ?? "unknown"}'`,
          "ALREADY_EXISTS",
          ErrorCategory.RESOURCE,
          {
            suggestion:
              "The index or column already exists. Use a different name or drop the existing index first.",
          },
        ),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

export function getTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    {
      name: "mysql_doc_create_index",
      title: "MySQL Create Doc Index",
      description: "Create an index on document fields.",
      group: "docstore",
      inputSchema: CreateDocIndexSchemaBase,
      outputSchema: CreateDocIndexOutputSchema,
      requiredScopes: ["write"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleCreateDocIndex(adapter, params),
    },
  ];
}
