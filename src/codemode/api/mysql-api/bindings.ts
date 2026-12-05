import type { MysqlApi } from "./mysql-api.js";
import { isRecord, isAsyncFn } from "../../../utils/type-guards.js";
import { progressFactory } from "../../../progress/index.js";
import {
  WRITE_ONLY_GROUPS,
  createBlockedWriteOnlyGroup,
  buildFilteredGroupBinding,
  enforceFailClosedWriteSweep,
} from "./readonly-filter.js";

type GroupApiRecord = Record<string, (...args: unknown[]) => Promise<unknown>>;

const GROUP_NAMES = [
  "core",
  "transactions",
  "json",
  "text",
  "fulltext",
  "performance",
  "optimization",
  "admin",
  "monitoring",
  "backup",
  "replication",
  "partitioning",
  "router",
  "proxysql",
  "shell",
  "schema",
  "events",
  "sysschema",
  "stats",
  "spatial",
  "security",
  "cluster",
  "roles",
  "docstore",
  "introspection",
  "migration",
  "vector",
] as const;

interface TopLevelAliasSpec {
  group: string;
  methods: readonly string[];
  prefix?: string;
}

const TOP_LEVEL_ALIAS_SPECS: readonly TopLevelAliasSpec[] = [
  {
    group: "core",
    methods: [
      "readQuery",
      "writeQuery",
      "listTables",
      "describeTable",
      "createTable",
      "dropTable",
      "createIndex",
      "getIndexes",
      "enableVersioning",
      "disableVersioning",
      "checkVersion",
      "conditionalUpdate",
    ],
  },
  {
    group: "transactions",
    methods: [
      "transactionBegin",
      "transactionCommit",
      "transactionRollback",
      "transactionSavepoint",
      "transactionRelease",
      "transactionRollbackTo",
      "transactionExecute",
    ],
  },
  {
    group: "json",
    prefix: "json",
    methods: [
      "extract",
      "set",
      "insert",
      "remove",
      "contains",
      "keys",
      "replace",
      "get",
      "search",
      "update",
      "validate",
      "merge",
      "diff",
      "stats",
      "indexSuggest",
      "normalize",
      "arrayAppend",
    ],
  },
  {
    group: "performance",
    methods: [
      "explain",
      "explainAnalyze",
      "slowQueries",
      "bufferPoolStats",
      "tableStats",
      "threadStats",
      "queryStats",
      "indexUsage",
      "detectQueryAnomalies",
      "detectBloatRisk",
      "detectConnectionSpike",
    ],
  },
  {
    group: "admin",
    methods: [
      "checkTable",
      "repairTable",
      "optimizeTable",
      "analyzeTable",
      "flushTables",
      "killQuery",
    ],
  },
  {
    group: "monitoring",
    methods: [
      "showStatus",
      "showVariables",
      "showProcesslist",
      "innodbStatus",
      "serverHealth",
    ],
  },
  {
    group: "backup",
    methods: ["createDump", "exportTable", "importData", "restoreDump"],
  },
  {
    group: "stats",
    methods: [
      "descriptive",
      "percentiles",
      "correlation",
      "regression",
      "timeSeries",
      "distribution",
      "histogram",
      "sampling",
    ],
  },
  {
    group: "vector",
    prefix: "vector",
    methods: ["search", "rangeSearch", "hybridSearch"],
  },
];

function toGroupApi(val: unknown): GroupApiRecord | undefined {
  if (!isRecord(val)) return undefined;
  const out: GroupApiRecord = {};
  for (const [k, v] of Object.entries(val)) {
    if (isAsyncFn(v)) out[k] = v;
  }
  return out;
}

function bindTopLevelAliases(bindings: Record<string, unknown>): void {
  for (const spec of TOP_LEVEL_ALIAS_SPECS) {
    const groupApi = toGroupApi(bindings[spec.group]);
    if (groupApi === undefined) continue;
    for (const method of spec.methods) {
      const fn = groupApi[method];
      if (fn !== undefined) {
        const aliasName =
          spec.prefix !== undefined
            ? `${spec.prefix}${method.charAt(0).toUpperCase()}${method.slice(1)}`
            : method;
        bindings[aliasName] = fn;
      }
    }
  }

  const coreApi = toGroupApi(bindings["core"]);
  if (coreApi !== undefined) {
    const versioningAlias: Record<string, unknown> = {};
    if (coreApi["enableVersioning"]) versioningAlias["enable"] = coreApi["enableVersioning"];
    if (coreApi["disableVersioning"]) versioningAlias["disable"] = coreApi["disableVersioning"];
    if (coreApi["checkVersion"]) versioningAlias["check"] = coreApi["checkVersion"];
    if (coreApi["conditionalUpdate"]) versioningAlias["conditionalUpdate"] = coreApi["conditionalUpdate"];
    if (Object.keys(versioningAlias).length > 0) {
      bindings["versioning"] = versioningAlias;
    }
  }

  bindings["sys"] = bindings["sysschema"];
}

export function createReportProgressBinding(
  progressToken: string | number | undefined,
): (
  progress: number,
  total?: number,
  message?: string,
) => Promise<{ success: boolean; error?: string }> {
  return (
    progress: number,
    total?: number,
    message?: string,
  ): Promise<{ success: boolean; error?: string }> => {
    if (progressToken !== undefined) {
      try {
        const reporter = progressFactory.create(progressToken);
        if (!reporter) {
          return Promise.resolve({ success: false, error: "Progress reporter is not available" });
        }
        reporter.report(progress, total, message);
        return Promise.resolve({ success: true });
      } catch (err) {
        return Promise.resolve({ success: false, error: String(err) });
      }
    }
    return Promise.resolve({ success: false, error: "No progress token available in context" });
  };
}

/**
 * Create a serializable API binding for the sandbox.
 */
export function buildSandboxBindings(
  api: MysqlApi,
  isReadonly: boolean,
): Record<string, unknown> {
  const bindings: Record<string, unknown> = {};
  const dynamicWriteMap =
    typeof api.getWriteMethodsByGroup === "function"
      ? api.getWriteMethodsByGroup()
      : undefined;

  for (const groupName of GROUP_NAMES) {
    const groupApi = api[groupName];
    if (isReadonly && WRITE_ONLY_GROUPS.has(groupName)) {
      bindings[groupName] = createBlockedWriteOnlyGroup(groupName, groupApi);
      continue;
    }
    bindings[groupName] = buildFilteredGroupBinding(
      groupName,
      groupApi,
      isReadonly,
      dynamicWriteMap?.get(groupName),
    );
  }

  bindings["help"] = () => api.help();
  bindings["reportProgress"] = createReportProgressBinding(api.baseContext?.progressToken);

  bindTopLevelAliases(bindings);
  enforceFailClosedWriteSweep(api, bindings, isReadonly);

  return bindings;
}
