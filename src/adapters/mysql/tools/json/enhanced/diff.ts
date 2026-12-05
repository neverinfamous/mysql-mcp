import type { MySQLAdapter } from "../../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../../types/index.js";
import {
  JsonDiffSchemaBase,
  JsonDiffOutputSchema,
  JsonDiffSchema,
} from "../../../schemas/index.js";
import { formatHandlerErrorResponse, withTokenEstimate } from "../../core/error-helpers.js";
import { READ_ONLY } from "../../../../../utils/annotations.js";

const MAX_KEYS = 50;
const MAX_STRING_LEN = 1000;
const BATCH_SIZE = 500;

interface JsonDiffItem {
  path: string;
  value1: unknown;
  value2: unknown;
}

function parseJsonKeys(raw: unknown): string[] {
  if (typeof raw === "string") {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  }
  return Array.isArray(raw) ? raw.map(String) : [];
}

function parseDiffValue(raw: unknown): unknown {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
  }

  const str = typeof parsed === "string" ? parsed : JSON.stringify(parsed);
  if (str && str.length > MAX_STRING_LEN) {
    return str.substring(0, MAX_STRING_LEN) + "... (truncated)";
  }
  return parsed;
}

async function computeSharedKeyDifferences(
  adapter: MySQLAdapter,
  json1: string,
  json2: string,
  sharedKeys: string[],
): Promise<{ differences: JsonDiffItem[]; truncated: boolean }> {
  const differences: JsonDiffItem[] = [];
  let truncated = false;
  const batches: string[][] = [];
  for (let i = 0; i < sharedKeys.length; i += BATCH_SIZE) {
    batches.push(sharedKeys.slice(i, i + BATCH_SIZE));
  }

  await batches.reduce(async (chain, batchKeys) => {
    await chain;
    if (truncated) return;

    const selectParts: string[] = [];
    const queryParams: unknown[] = [];

    batchKeys.forEach((key, index) => {
      selectParts.push(
        `JSON_EXTRACT(j1, CONCAT('$."', ?, '"')) as v1_${index}`,
        `JSON_EXTRACT(j2, CONCAT('$."', ?, '"')) as v2_${index}`,
      );
      const escapedKey = key.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      queryParams.push(escapedKey, escapedKey);
    });

    const diffSql = `SELECT ${selectParts.join(", ")} FROM (SELECT CAST(? AS JSON) as j1, CAST(? AS JSON) as j2) as t`;
    queryParams.push(json1, json2);

    const diffResult = await adapter.executeReadQuery(diffSql, queryParams);
    const diffRow = diffResult.rows?.[0];

    for (let index = 0; index < batchKeys.length; index++) {
      const key = batchKeys[index];
      if (key === undefined) continue;
      const v1Raw = diffRow?.[`v1_${index}`];
      const v2Raw = diffRow?.[`v2_${index}`];

      if (JSON.stringify(v1Raw) !== JSON.stringify(v2Raw)) {
        differences.push({
          path: `$.${key}`,
          value1: parseDiffValue(v1Raw),
          value2: parseDiffValue(v2Raw),
        });
        if (differences.length >= MAX_KEYS) {
          truncated = true;
          break;
        }
      }
    }
  }, Promise.resolve());

  return { differences, truncated };
}

function capDiffKeyLists(lists: string[][]): boolean {
  let truncated = false;
  for (const arr of lists) {
    if (arr.length > MAX_KEYS) {
      arr.length = MAX_KEYS;
      truncated = true;
    }
  }
  return truncated;
}

async function computeJsonDifferences(
  adapter: MySQLAdapter,
  json1: string,
  json2: string,
  identical: boolean,
  type1: unknown,
  type2: unknown,
  sharedKeys: string[],
): Promise<{ differences: JsonDiffItem[]; truncated: boolean }> {
  if (identical) return { differences: [], truncated: false };
  if (type1 !== "OBJECT" || type2 !== "OBJECT") {
    return {
      differences: [{ path: "$", value1: parseDiffValue(json1), value2: parseDiffValue(json2) }],
      truncated: false,
    };
  }
  if (sharedKeys.length === 0) return { differences: [], truncated: false };
  return computeSharedKeyDifferences(adapter, json1, json2, sharedKeys);
}

async function executeJsonDiff(
  adapter: MySQLAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const { json1, json2 } = JsonDiffSchema.parse(params);

    const sql = `
      SELECT 
          JSON_CONTAINS(j1, j2) as json1_contains_json2,
          JSON_CONTAINS(j2, j1) as json2_contains_json1,
          CASE WHEN j1 = j2 THEN 1 ELSE 0 END as identical,
          JSON_LENGTH(j1) as json1_length,
          JSON_LENGTH(j2) as json2_length,
          JSON_KEYS(j1) as json1_keys,
          JSON_KEYS(j2) as json2_keys,
          JSON_TYPE(j1) as json1_type,
          JSON_TYPE(j2) as json2_type
      FROM (SELECT CAST(? AS JSON) as j1, CAST(? AS JSON) as j2) as docs
    `;
    const result = await adapter.executeReadQuery(sql, [json1, json2]);

    const row = result.rows?.[0];
    const identical = row?.["identical"] === 1;
    const json1Keys = parseJsonKeys(row?.["json1_keys"]);
    const json2Keys = parseJsonKeys(row?.["json2_keys"]);
    const json1KeySet = new Set(json1Keys);
    const json2KeySet = new Set(json2Keys);
    const addedKeys = json2Keys.filter((k) => !json1KeySet.has(k));
    const removedKeys = json1Keys.filter((k) => !json2KeySet.has(k));
    const sharedKeys = json1Keys.filter((k) => json2KeySet.has(k));

    let truncated = capDiffKeyLists([json1Keys, json2Keys, addedKeys, removedKeys, sharedKeys]);
    const diffRes = await computeJsonDifferences(
      adapter, json1, json2, identical, row?.["json1_type"], row?.["json2_type"], sharedKeys,
    );
    truncated = truncated || diffRes.truncated;

    return withTokenEstimate({
      success: true,
      data: {
        identical,
        json1ContainsJson2: row?.["json1_contains_json2"] === 1,
        json2ContainsJson1: row?.["json2_contains_json1"] === 1,
        json1Length: row?.["json1_length"],
        json2Length: row?.["json2_length"],
        json1Keys,
        json2Keys,
        addedKeys,
        removedKeys,
        differences: diffRes.differences,
        ...(truncated ? { truncated: true } : {}),
      },
    });
  } catch (err: unknown) {
    return formatHandlerErrorResponse(err, { module: "json", tool: "mysql_json_diff" });
  }
}

export function createJsonDiffTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_json_diff",
    title: "MySQL JSON Diff",
    description: "Compare two JSON documents and identify differences.",
    group: "json",
    inputSchema: JsonDiffSchemaBase,
    outputSchema: JsonDiffOutputSchema,
    requiredScopes: ["read"],
    annotations: READ_ONLY,
    handler: async (params: unknown, _context: RequestContext) =>
      executeJsonDiff(adapter, params),
  };
}
