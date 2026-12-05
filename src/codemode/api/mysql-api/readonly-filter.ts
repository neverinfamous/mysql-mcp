/**
 * mysql-mcp - Code Mode Readonly Filtering Helpers
 *
 * Enforces fail-closed readonly protection over tool groups,
 * canonical/alias methods, and final reference-identity sweeping.
 */

import type { MysqlApi } from "./mysql-api.js";
import { isAsyncFn, isRecord } from "../../../utils/type-guards.js";
import { METHOD_ALIASES, GROUP_EXAMPLES } from "../constants/index.js";

/** Groups that are completely write-oriented and blocked in readonly mode */
export const WRITE_ONLY_GROUPS: ReadonlySet<string> = new Set([
  "transactions",
  "admin",
  "backup",
  "partitioning",
  "roles",
  "events",
  "shell",
]);

/** Static fallback write methods for mixed groups (complemented by readOnlyHint !== true) */
export const STATIC_WRITE_METHODS: Readonly<Record<string, ReadonlySet<string>>> = {
  core: new Set([
    "writeQuery",
    "dropTable",
    "createTable",
    "createIndex",
    "enableVersioning",
    "disableVersioning",
    "conditionalUpdate",
  ]),
  docstore: new Set([
    "docAdd",
    "docModify",
    "docRemove",
    "docCreateCollection",
    "docDropCollection",
    "docCreateIndex",
  ]),
  schema: new Set([
    "createSchema",
    "dropSchema",
    "createView",
    "dropView",
    "createTrigger",
    "dropTrigger",
  ]),
  migration: new Set(["init", "record", "apply", "rollback"]),
  json: new Set([
    "set",
    "insert",
    "remove",
    "replace",
    "update",
    "merge",
    "arrayAppend",
  ]),
  fulltext: new Set(["fulltextCreate", "fulltextDrop"]),
  spatial: new Set(["createColumn", "createIndex"]),
  proxysql: new Set(["commands"]),
  stats: new Set(["histogram"]),
  vector: new Set([
    "store",
    "batchStore",
    "delete",
    "createIndex",
    "optimize",
    "vectorStore",
    "vectorBatchStore",
    "vectorDelete",
    "vectorCreateIndex",
    "vectorOptimize",
  ]),
};

export function createBlockedWriteOnlyGroup(
  groupName: string,
  groupApi: Record<string, (...args: unknown[]) => Promise<unknown>>,
): Record<string, unknown> {
  const blockedStub = (): { success: false; error: string } => ({
    success: false,
    error: `Readonly mode: the '${groupName}' group is not available in readonly mode`,
  });
  const stubbed: Record<string, unknown> = {};
  for (const method of Object.keys(groupApi)) {
    stubbed[method] = blockedStub;
  }
  let cachedHelp: {
    success: true;
    data: { methods: string[]; readonly: true; note: string };
    metrics: { tokenEstimate: number };
  } | null = null;
  stubbed["help"] = () => {
    cachedHelp ??= {
      success: true,
      data: {
        methods: Object.keys(groupApi),
        readonly: true,
        note: `All methods in '${groupName}' are blocked in readonly mode`,
      },
      metrics: { tokenEstimate: 30 },
    };
    return cachedHelp;
  };
  return stubbed;
}

function createGroupHelpFn(
  groupName: string,
  groupApi: Record<string, unknown>,
): () => {
  success: true;
  data: { methods: string[]; methodAliases: string[]; examples: string[] | undefined };
  metrics: { tokenEstimate: number };
} {
  let cachedHelp: {
    success: true;
    data: { methods: string[]; methodAliases: string[]; examples: string[] | undefined };
    metrics: { tokenEstimate: number };
  } | null = null;
  return () => {
    if (cachedHelp === null) {
      const allMethodNames = Object.keys(groupApi);
      const aliases = METHOD_ALIASES[groupName] ?? {};
      const groupLower = groupName.toLowerCase();
      const canonicalMethodNames: string[] = [];
      const usefulAliases: string[] = [];
      for (const name of allMethodNames) {
        if (Object.hasOwn(aliases, name)) {
          if (!name.toLowerCase().startsWith(groupLower)) usefulAliases.push(name);
        } else {
          canonicalMethodNames.push(name);
        }
      }
      cachedHelp = {
        success: true,
        data: {
          methods: canonicalMethodNames,
          methodAliases: usefulAliases,
          examples: GROUP_EXAMPLES[groupName],
        },
        metrics: { tokenEstimate: 50 },
      };
    }
    return cachedHelp;
  };
}

export function buildFilteredGroupBinding(
  groupName: string,
  groupApi: Record<string, (...args: unknown[]) => Promise<unknown>>,
  isReadonly: boolean,
  dynamicWriteSet?: ReadonlySet<string>,
): Record<string, unknown> {
  const helpFn = createGroupHelpFn(groupName, groupApi);
  if (!isReadonly) {
    return { ...groupApi, help: helpFn };
  }

  const groupWriteMethods = new Set<string>(STATIC_WRITE_METHODS[groupName] ?? []);
  if (dynamicWriteSet) {
    for (const m of dynamicWriteSet) {
      groupWriteMethods.add(m);
    }
  }

  const aliases = METHOD_ALIASES[groupName] ?? {};
  const filteredApi: Record<string, unknown> = {};
  for (const method of Object.keys(groupApi)) {
    const canonicalTarget = aliases[method] ?? method;
    if (groupWriteMethods.has(method) || groupWriteMethods.has(canonicalTarget)) {
      filteredApi[method] = (): { success: false; error: string } => ({
        success: false,
        error: `Readonly mode: '${groupName}.${method}()' is a write operation and cannot be used when readonly is true`,
      });
    } else {
      filteredApi[method] = groupApi[method];
    }
  }
  filteredApi["help"] = helpFn;
  return filteredApi;
}

function blockGroupWriteMethods(
  groupName: string,
  subObj: Record<string, unknown>,
  writeFnRegistry: ReadonlySet<(...args: unknown[]) => Promise<unknown>>,
): void {
  for (const [subKey, subVal] of Object.entries(subObj)) {
    if (subKey === "help" || !isAsyncFn(subVal)) continue;
    if (!writeFnRegistry.has(subVal)) continue;
    subObj[subKey] = (): { success: false; error: string } => ({
      success: false,
      error: `Readonly mode: '${groupName}.${subKey}()' is a write operation and cannot be used when readonly is true`,
    });
  }
}

/**
 * Fail-closed function-reference sweep ensuring zero unguarded write
 * function references survive anywhere in sandbox bindings when readonly is true.
 */
export function enforceFailClosedWriteSweep(
  api: MysqlApi,
  bindings: Record<string, unknown>,
  isReadonly: boolean,
): void {
  const writeFnRegistry =
    typeof api.getWriteFnRegistry === "function"
      ? api.getWriteFnRegistry()
      : undefined;

  if (!isReadonly || !writeFnRegistry || writeFnRegistry.size === 0) {
    return;
  }

  for (const [key, val] of Object.entries(bindings)) {
    if (key === "help" || key === "reportProgress") continue;
    if (isAsyncFn(val) && writeFnRegistry.has(val)) {
      bindings[key] = (): { success: false; error: string } => ({
        success: false,
        error: `Readonly mode: 'mysql.${key}()' is a write operation and cannot be used when readonly is true`,
      });
    } else if (isRecord(val)) {
      blockGroupWriteMethods(key, val, writeFnRegistry);
    }
  }
}
