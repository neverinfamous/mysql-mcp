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
import { isRecord } from "../../../../../utils/type-guards.js";

const MAX_KEYS = 50;
const MAX_STRING_LEN = 1000;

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

function areJsonValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!areJsonValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const recA = isRecord(a) ? a : undefined;
    const recB = isRecord(b) ? b : undefined;
    if (!recA || !recB) return false;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.hasOwn(recB, k) || !areJsonValuesEqual(recA[k], recB[k])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function formatDiffValue(val: unknown): unknown {
  if (val === undefined) return undefined;
  const str = typeof val === "string" ? val : JSON.stringify(val);
  if (str && str.length > MAX_STRING_LEN) {
    return str.substring(0, MAX_STRING_LEN) + "... (truncated)";
  }
  return val;
}

function computeSharedKeyDifferences(
  doc1: Record<string, unknown>,
  doc2: Record<string, unknown>,
  sharedKeys: string[],
): { differences: JsonDiffItem[]; truncated: boolean } {
  const differences: JsonDiffItem[] = [];
  let truncated = false;
  for (const key of sharedKeys) {
    const val1 = Object.hasOwn(doc1, key) ? doc1[key] : undefined;
    const val2 = Object.hasOwn(doc2, key) ? doc2[key] : undefined;
    if (!areJsonValuesEqual(val1, val2)) {
      differences.push({
        path: `$.${key}`,
        value1: formatDiffValue(val1),
        value2: formatDiffValue(val2),
      });
      if (differences.length >= MAX_KEYS) {
        truncated = true;
        break;
      }
    }
  }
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

function computeJsonDifferences(
  json1: string,
  json2: string,
  identical: boolean,
  type1: unknown,
  type2: unknown,
  sharedKeys: string[],
): { differences: JsonDiffItem[]; truncated: boolean } {
  if (identical) return { differences: [], truncated: false };
  const doc1: unknown = JSON.parse(json1);
  const doc2: unknown = JSON.parse(json2);
  if (type1 !== "OBJECT" || type2 !== "OBJECT" || !isRecord(doc1) || !isRecord(doc2)) {
    return {
      differences: [{ path: "$", value1: formatDiffValue(doc1), value2: formatDiffValue(doc2) }],
      truncated: false,
    };
  }
  if (sharedKeys.length === 0) return { differences: [], truncated: false };
  return computeSharedKeyDifferences(doc1, doc2, sharedKeys);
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
    const diffRes = computeJsonDifferences(
      json1, json2, identical, row?.["json1_type"], row?.["json2_type"], sharedKeys,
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
