import { getString, toFiniteNumber } from "../../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { escapeLikeLiteral } from "../../../../utils/validators.js";
import {
  formatHandlerErrorResponse,
  withTokenEstimate,
} from "../core/error-helpers.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import {
  type ToolDefinition,
  type RequestContext,
  ConflictError,
  ErrorCategory,
  MySQLMcpError,
  ValidationError,
} from "../../../../types/index.js";
import {
  IDENTIFIER_RE,
  checkCollectionExists,
  escapeTableRef,
} from "./helpers.js";
import {
  ListCollectionsSchema,
  ListCollectionsSchemaBase,
  CreateCollectionSchema,
  CreateCollectionSchemaBase,
  DropCollectionSchema,
  DropCollectionSchemaBase,
  CollectionInfoSchema,
  CollectionInfoSchemaBase,
  ListCollectionsOutputSchema,
  CreateCollectionOutputSchema,
  DropCollectionOutputSchema,
  CollectionInfoOutputSchema,
} from "../../schemas/index.js";
import {
  READ_ONLY,
  WRITE,
  DESTRUCTIVE,
} from "../../../../utils/annotations.js";

async function handleListCollections(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { schema } = ListCollectionsSchema.parse(params);

    if (schema && !IDENTIFIER_RE.test(schema)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid schema name"));
    }

    if (schema) {
      const schemaCheck = await adapter.executeReadQuery(`SHOW SCHEMAS LIKE '${escapeLikeLiteral(schema)}'`);
      if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
        return formatHandlerErrorResponse(
          new MySQLMcpError(`Schema '${schema}' does not exist`, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE),
        );
      }
    }

    const showTablesQuery = schema ? `SHOW TABLE STATUS FROM \`${schema}\`` : `SHOW TABLE STATUS`;
    const schemaClause = schema
      ? `TABLE_SCHEMA = '${schema.replace(/'/g, "''")}'`
      : `TABLE_SCHEMA = DATABASE()`;
    const infoQuery = `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM information_schema.columns WHERE ${schemaClause} AND COLUMN_NAME IN ('doc', '_id')`;

    const [tablesResult, infoResult] = await Promise.all([
      adapter.executeReadQuery(showTablesQuery),
      adapter.executeReadQuery(infoQuery),
    ]);
    const tables = tablesResult.rows ?? [];
    const tableCols = new Map<string, Set<string>>();
    for (const row of infoResult.rows ?? []) {
      const tName = getString(row, "TABLE_NAME");
      const cName = getString(row, "COLUMN_NAME");
      const dType = typeof row["DATA_TYPE"] === "string" ? row["DATA_TYPE"].toLowerCase() : "";

      if (!tableCols.has(tName)) tableCols.set(tName, new Set());
      const cols = tableCols.get(tName);
      if (cols) {
        if (cName === "doc" && dType === "json") cols.add("doc");
        if (cName === "_id") cols.add("_id");
      }
    }
    const validCollections = new Set(
      Array.from(tableCols.entries())
        .filter(([, cols]) => cols.has("doc") && cols.has("_id"))
        .map(([tName]) => tName),
    );

    const collections: Record<string, unknown>[] = [];
    for (const row of tables) {
      const tableName = getString(row, "Name");
      if (!tableName) continue;
      if (validCollections.has(tableName)) {
        const rawComment = row["Comment"];
        collections.push({
          name: sanitizeLogText(tableName),
          comment: typeof rawComment === "string" ? sanitizeLogText(rawComment) : "",
          rowCount: toFiniteNumber(row["Rows"]) ?? 0,
        });
      }
    }
    return withTokenEstimate({
      success: true,
      data: { collections, count: collections.length },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

async function buildCreateCollectionSql(
  adapter: MySQLAdapter,
  tableRef: string,
  ifNotExists: boolean | undefined,
  validation: { level?: string | undefined; schema?: unknown } | undefined,
): Promise<{ sql?: string; errorResponse?: unknown }> {
  const createClause = ifNotExists ? "CREATE TABLE IF NOT EXISTS" : "CREATE TABLE";
  const validationLevel =
    validation?.level ??
    (validation?.schema !== undefined && validation?.schema !== null
      ? "STRICT"
      : "OFF");

  if (validationLevel === "OFF") {
    return {
      sql: `${createClause} ${tableRef} (
                doc JSON,
                _id VARBINARY(32) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(doc, '$._id'))) STORED PRIMARY KEY,
                _json_schema JSON GENERATED ALWAYS AS ('{}') VIRTUAL
            ) ENGINE=InnoDB`,
    };
  }

  const schemaJson = JSON.stringify(validation?.schema ?? {});
  const escapedSchemaJson = schemaJson.replace(/\\/g, "\\\\").replace(/'/g, "''");

  try {
    await adapter.executeReadQuery(`SELECT JSON_SCHEMA_VALID('${escapedSchemaJson}', '{}')`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      errorResponse: formatHandlerErrorResponse(
        new ValidationError(`Invalid JSON Schema definition: ${msg.replace(/^.*: /, "")}`),
      ),
    };
  }

  return {
    sql: `${createClause} ${tableRef} (
                doc JSON,
                _id VARBINARY(32) GENERATED ALWAYS AS (JSON_UNQUOTE(JSON_EXTRACT(doc, '$._id'))) STORED PRIMARY KEY,
                CHECK (JSON_SCHEMA_VALID('${escapedSchemaJson}', doc))
            ) ENGINE=InnoDB`,
  };
}

async function handleCreateCollection(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  let name: string | undefined;
  let schema: string | undefined;
  try {
    const parsed = CreateCollectionSchema.parse(params);
    name = parsed.name;
    schema = parsed.schema;
    const { ifNotExists, validation } = parsed;
    if (!IDENTIFIER_RE.test(name)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid collection name"));
    }
    if (schema && !IDENTIFIER_RE.test(schema)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid schema name"));
    }

    const tableRef = escapeTableRef(name, schema);

    if (ifNotExists) {
      const check = await checkCollectionExists(adapter, name, schema);
      if (check.exists) {
        return withTokenEstimate({
          success: true,
          data: { skipped: true, collection: name, reason: "Collection already exists" },
        });
      }
      if (check.reason === "schema") {
        return formatHandlerErrorResponse(
          new MySQLMcpError(`Schema '${check.name}' does not exist`, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE),
        );
      }
      if (check.reason === "not_a_collection") {
        return formatHandlerErrorResponse(
          new ValidationError(`Table '${check.name}' already exists but is not a valid document collection`),
        );
      }
    }

    const { sql, errorResponse } = await buildCreateCollectionSql(
      adapter,
      tableRef,
      ifNotExists,
      validation,
    );
    if (errorResponse !== undefined || !sql) {
      return errorResponse;
    }

    await adapter.executeQuery(sql);
    adapter.clearSchemaCache();
    return withTokenEstimate({ success: true, data: { collection: name } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("unknown database")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(`Schema '${schema ?? "unknown"}' does not exist`, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE),
      );
    }
    if (message.toLowerCase().includes("already exists")) {
      return formatHandlerErrorResponse(
        new ConflictError(`Collection '${name ?? "unknown"}' already exists`, undefined, {
          suggestion: "Collection already exists. Use ifNotExists: true to skip creation or choose a different name.",
        }),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

async function handleDropCollection(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  let name: string | undefined;
  let schema: string | undefined;
  try {
    const parsed = DropCollectionSchema.parse(params);
    name = parsed.name;
    schema = parsed.schema;
    const { ifExists } = parsed;
    if (!IDENTIFIER_RE.test(name)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid collection name"));
    }
    if (schema && !IDENTIFIER_RE.test(schema)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid schema name"));
    }

    const tableRef = escapeTableRef(name, schema);

    const check = await checkCollectionExists(adapter, name, schema);
    if (!check.exists) {
      if (check.reason === "schema") {
        return formatHandlerErrorResponse(
          new MySQLMcpError(`Schema '${check.name}' does not exist`, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE),
        );
      }
      if (check.reason === "not_a_collection") {
        return formatHandlerErrorResponse(
          new ValidationError(`Table '${name}' exists but is not a valid document collection`),
        );
      }
      if (ifExists) {
        return withTokenEstimate({
          success: true,
          data: { collection: name, skipped: true, reason: "Collection did not exist" },
        });
      }
    }

    await adapter.executeQuery(`DROP TABLE ${ifExists ? "IF EXISTS " : ""}${tableRef}`);
    adapter.clearSchemaCache();
    return withTokenEstimate({ success: true, data: { collection: name } });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.toLowerCase().includes("unknown table")) {
      return formatHandlerErrorResponse(
        new MySQLMcpError(`Collection '${name ?? "unknown"}' does not exist`, "TABLE_NOT_FOUND", ErrorCategory.RESOURCE),
      );
    }
    return formatHandlerErrorResponse(error);
  }
}

async function handleCollectionInfo(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { collection, schema } = CollectionInfoSchema.parse(params);
    if (!IDENTIFIER_RE.test(collection)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid collection name"));
    }
    if (schema && !IDENTIFIER_RE.test(schema)) {
      return formatHandlerErrorResponse(new ValidationError("Invalid schema name"));
    }

    const check = await checkCollectionExists(adapter, collection, schema);
    if (!check.exists) {
      if (check.reason === "schema") {
        throw new MySQLMcpError(`Schema '${check.name}' does not exist`, "SCHEMA_NOT_FOUND", ErrorCategory.RESOURCE);
      }
      if (check.reason === "not_a_collection") {
        throw new ValidationError(`Table '${check.name}' exists but is not a valid document collection`);
      }
      throw new MySQLMcpError(`Collection '${check.name}' does not exist`, "TABLE_NOT_FOUND", ErrorCategory.RESOURCE);
    }

    const schemaPrefix = schema ? `FROM \`${schema}\` ` : "";
    const tableRef = escapeTableRef(collection, schema);
    const [tableStatus, keysResult] = await Promise.all([
      adapter.executeReadQuery(
        `SHOW TABLE STATUS ${schemaPrefix}WHERE Name = ?`,
        [collection],
      ),
      adapter.executeReadQuery(`SHOW KEYS FROM ${tableRef}`),
    ]);

    if (!tableStatus.rows || tableStatus.rows.length === 0) {
      throw new MySQLMcpError(`Collection '${collection}' does not exist`, "TABLE_NOT_FOUND", ErrorCategory.RESOURCE);
    }

    const stats = tableStatus.rows[0];
    const rowCount = stats && typeof stats === "object" && "Rows" in stats ? (toFiniteNumber(stats["Rows"]) ?? 0) : 0;
    const dataSize = stats && typeof stats === "object" && "Data_length" in stats ? (toFiniteNumber(stats["Data_length"]) ?? 0) : 0;
    const indexSize = stats && typeof stats === "object" && "Index_length" in stats ? (toFiniteNumber(stats["Index_length"]) ?? 0) : 0;

    const indexes = (keysResult.rows ?? []).map((r) => ({
      INDEX_NAME: typeof r["Key_name"] === "string" ? sanitizeLogText(r["Key_name"]) : r["Key_name"],
      COLUMN_NAME: typeof r["Column_name"] === "string" ? sanitizeLogText(r["Column_name"]) : r["Column_name"],
      SEQ_IN_INDEX: r["Seq_in_index"],
      NON_UNIQUE: r["Non_unique"],
    }));

    return withTokenEstimate({
      success: true,
      data: {
        collection: sanitizeLogText(collection),
        info: { rowCount, dataSize, indexSize, indexes },
      },
    });
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error);
  }
}

export function getTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [
    {
      name: "mysql_doc_list_collections",
      title: "MySQL List Collections",
      description: "List JSON document collections in a schema.",
      group: "docstore",
      inputSchema: ListCollectionsSchemaBase,
      outputSchema: ListCollectionsOutputSchema,
      requiredScopes: ["read"],
      annotations: READ_ONLY,
      handler: async (params: unknown, _context: RequestContext) =>
        handleListCollections(adapter, params),
    },
    {
      name: "mysql_doc_create_collection",
      title: "MySQL Create Collection",
      description: "Create a new JSON document collection.",
      group: "docstore",
      inputSchema: CreateCollectionSchemaBase,
      outputSchema: CreateCollectionOutputSchema,
      requiredScopes: ["write"],
      annotations: WRITE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleCreateCollection(adapter, params),
    },
    {
      name: "mysql_doc_drop_collection",
      title: "MySQL Drop Collection",
      description: "Drop a document collection.",
      group: "docstore",
      inputSchema: DropCollectionSchemaBase,
      outputSchema: DropCollectionOutputSchema,
      requiredScopes: ["admin"],
      annotations: DESTRUCTIVE,
      handler: async (params: unknown, _context: RequestContext) =>
        handleDropCollection(adapter, params),
    },
    {
      name: "mysql_doc_collection_info",
      title: "MySQL Collection Info",
      description: "Get collection statistics.",
      group: "docstore",
      inputSchema: CollectionInfoSchemaBase,
      outputSchema: CollectionInfoOutputSchema,
      requiredScopes: ["read"],
      annotations: READ_ONLY,
      handler: async (params: unknown, _context: RequestContext) =>
        handleCollectionInfo(adapter, params),
    },
  ];
}
