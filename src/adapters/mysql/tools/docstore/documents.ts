import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import {
  IDENTIFIER_RE,
  JSON_PATH_RE,
  parseDocFilter,
  escapeTableRef,
} from "./helpers.js";
import {
  FindSchema,
  FindSchemaBase,
  AddDocSchema,
  AddDocSchemaBase,
  ModifyDocSchema,
  ModifyDocSchemaBase,
  RemoveDocSchema,
  RemoveDocSchemaBase,
  FindDocOutputSchema,
  AddDocOutputSchema,
  ModifyDocOutputSchema,
  RemoveDocOutputSchema,
} from "../../schemas/index.js";
import {
  READ_ONLY,
  WRITE,
  DESTRUCTIVE,
} from "../../../../utils/annotations.js";

function normalizeJsonPath(rawPath: string, rootAction: string): string {
  let formattedPath = rawPath;
  if (!formattedPath.startsWith("$")) {
    formattedPath = formattedPath.startsWith("[")
      ? "$" + formattedPath
      : "$." + formattedPath;
  }
  if (!JSON_PATH_RE.test(formattedPath)) {
    throw new ValidationError(
      `Invalid field path: "${rawPath}". Paths must be valid JSON paths.`,
    );
  }
  if (formattedPath === "$") {
    throw new ValidationError(
      `The path expression '$' is not allowed. You cannot ${rootAction} the root document.`,
    );
  }
  return formattedPath;
}

async function handleFindDocuments(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { collection, schema, filter, fields, limit, offset } =
      FindSchema.parse(params);
    if (!IDENTIFIER_RE.test(collection))
      throw new ValidationError("Invalid collection name");
    if (schema && !IDENTIFIER_RE.test(schema))
      throw new ValidationError("Invalid schema name");

    let selectClause = "_id, doc";
    if (fields && fields.length > 0) {
      for (const f of fields) {
        if (!/^[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(f)) {
          throw new ValidationError(
            `Invalid field name: "${f}". Field names must be valid identifiers or dot-notation paths.`,
          );
        }
      }
      selectClause =
        "_id, JSON_OBJECT(" +
        fields.map((f) => `'${f}', JSON_EXTRACT(doc, '$.${f}')`).join(", ") +
        ") as doc";
    }

    const tableRef = escapeTableRef(collection, schema);
    let query = `(SELECT ${selectClause} FROM ${tableRef}`;
    let queryParams: unknown[] = [];

    if (filter) {
      const { where, params: whereParams } = parseDocFilter(filter);
      query += ` WHERE ${where}`;
      queryParams = whereParams;
    }

    query += ` LIMIT ${String(limit)} OFFSET ${String(offset)})`;

    const result = await adapter.executeReadQuery(query, queryParams);
    const docs = (result.rows ?? []).map((row) => {
      const docValue = row["doc"];
      const idValue = row["_id"];
      const parsed: unknown =
        typeof docValue === "string" ? JSON.parse(docValue) : docValue;

      if (
        idValue !== undefined &&
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        !("_id" in parsed)
      ) {
        const idStr = Buffer.isBuffer(idValue)
          ? idValue.toString("utf8")
          : idValue;
        Object.assign(parsed, { _id: idStr });
      }
      return parsed;
    });
    return withTokenEstimate({
      success: true,
      data: { documents: docs, count: docs.length },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

async function handleAddDocuments(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { collection, schema, documents } = AddDocSchema.parse(params);
    if (!IDENTIFIER_RE.test(collection))
      throw new ValidationError("Invalid collection name");
    if (schema && !IDENTIFIER_RE.test(schema))
      throw new ValidationError("Invalid schema name");

    const tableRef = escapeTableRef(collection, schema);
    const placeholders = documents.map(() => "(?)").join(", ");
    const insertParams = documents.map((doc) => {
      doc["_id"] ??= crypto.randomUUID().replace(/-/g, "");
      return JSON.stringify(doc);
    });

    const result = await adapter.executeQuery(
      `INSERT INTO ${tableRef} (doc) VALUES ${placeholders}`,
      insertParams,
    );

    return withTokenEstimate({
      success: true,
      data: { inserted: result.rowsAffected ?? documents.length },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

function appendJsonDocPairs(
  fnName: "JSON_SET" | "JSON_ARRAY_APPEND",
  verb: "overwrite" | "append to",
  entriesObj: Record<string, unknown>,
  docExpr: string,
  updateParams: unknown[],
): string {
  const entries = Object.entries(entriesObj);
  if (entries.length === 0) return docExpr;
  const placeholders: string[] = [];
  for (const [rawPath, value] of entries) {
    const formattedPath = normalizeJsonPath(rawPath, verb);
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new ValidationError(`Property '${rawPath}' cannot have an undefined value`);
    }
    placeholders.push("?, CAST(CONVERT(? USING utf8mb4) AS JSON)");
    updateParams.push(formattedPath, serialized);
  }
  return `${fnName}(${docExpr}, ${placeholders.join(", ")})`;
}

async function handleModifyDocuments(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { collection, schema, filter, set, unset, arrayAppend } =
      ModifyDocSchema.parse(params);
    if (!IDENTIFIER_RE.test(collection))
      throw new ValidationError("Invalid collection name");
    if (schema && !IDENTIFIER_RE.test(schema))
      throw new ValidationError("Invalid schema name");

    let docExpr = "doc";
    const updateParams: unknown[] = [];
    if (set) {
      docExpr = appendJsonDocPairs("JSON_SET", "overwrite", set, docExpr, updateParams);
    }
    if (unset && unset.length > 0) {
      const placeholders: string[] = [];
      for (const rawPath of unset) {
        placeholders.push("?");
        updateParams.push(normalizeJsonPath(rawPath, "unset"));
      }
      docExpr = `JSON_REMOVE(${docExpr}, ${placeholders.join(", ")})`;
    }
    if (arrayAppend) {
      docExpr = appendJsonDocPairs("JSON_ARRAY_APPEND", "append to", arrayAppend, docExpr, updateParams);
    }

    if (docExpr === "doc")
      throw new ValidationError("No modifications specified");

    const { where, params: whereParams } = parseDocFilter(filter);
    const tableRef = escapeTableRef(collection, schema);
    const query = `UPDATE ${tableRef} SET doc = ${docExpr} WHERE ${where}`;
    const result = await adapter.executeQuery(query, [
      ...updateParams,
      ...whereParams,
    ]);
    return withTokenEstimate({
      success: true,
      data: { modified: result.rowsAffected ?? 0 },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

async function handleRemoveDocuments(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { collection, schema, filter } = RemoveDocSchema.parse(params);
    if (!IDENTIFIER_RE.test(collection))
      throw new ValidationError("Invalid collection name");
    if (schema && !IDENTIFIER_RE.test(schema))
      throw new ValidationError("Invalid schema name");

    const { where, params: whereParams } = parseDocFilter(filter);
    const tableRef = escapeTableRef(collection, schema);
    const query = `DELETE FROM ${tableRef} WHERE ${where}`;
    const result = await adapter.executeQuery(query, whereParams);
    return withTokenEstimate({
      success: true,
      data: { removed: result.rowsAffected ?? 0 },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function getTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    {
      name: "mysql_doc_find",
      title: "MySQL Find Documents",
      description: "Query documents in a collection.",
      group: "docstore",
      inputSchema: FindSchemaBase,
      outputSchema: FindDocOutputSchema,
      requiredScopes: ["read"],
      annotations: READ_ONLY,
      handler: async (params: unknown, _context: RequestContext) =>
        handleFindDocuments(adapter, params),
    },
    {
      name: "mysql_doc_add",
      title: "MySQL Add Documents",
      description: "Add documents to a collection.",
      group: "docstore",
      inputSchema: AddDocSchemaBase,
      outputSchema: AddDocOutputSchema,
      requiredScopes: ["write"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleAddDocuments(adapter, params),
    },
    {
      name: "mysql_doc_modify",
      title: "MySQL Modify Documents",
      description: "Update documents in a collection.",
      group: "docstore",
      inputSchema: ModifyDocSchemaBase,
      outputSchema: ModifyDocOutputSchema,
      requiredScopes: ["write"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleModifyDocuments(adapter, params),
    },
    {
      name: "mysql_doc_remove",
      title: "MySQL Remove Documents",
      description: "Remove documents from a collection.",
      group: "docstore",
      inputSchema: RemoveDocSchemaBase,
      outputSchema: RemoveDocOutputSchema,
      requiredScopes: ["write"],
      annotations: DESTRUCTIVE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleRemoveDocuments(adapter, params),
    },
  ];
}
