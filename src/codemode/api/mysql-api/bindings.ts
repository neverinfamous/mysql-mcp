import type { MysqlApi } from "./mysql-api.js";
import { isRecord, isAsyncFn } from "../../../utils/type-guards.js";
import { progressFactory } from "../../../progress/index.js";
import { redactInlineSecrets, sanitizeLogText } from "../../../utils/log-sanitizer.js";
import {
  WRITE_ONLY_GROUPS,
  createBlockedWriteOnlyGroup,
  buildFilteredGroupBinding,
  enforceFailClosedWriteSweep,
} from "./readonly-filter.js";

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

function bindTopLevelAliases(bindings: Record<string, unknown>): void {
  for (const spec of TOP_LEVEL_ALIAS_SPECS) {
    const groupObj = bindings[spec.group];
    if (!isRecord(groupObj)) continue;
    for (const method of spec.methods) {
      const fn = groupObj[method];
      if (isAsyncFn(fn)) {
        const aliasName =
          spec.prefix !== undefined
            ? `${spec.prefix}${method.charAt(0).toUpperCase()}${method.slice(1)}`
            : method;
        bindings[aliasName] = fn;
      }
    }
  }

  const coreObj = bindings["core"];
  if (isRecord(coreObj)) {
    const versioningAlias: Record<string, unknown> = {};
    if (isAsyncFn(coreObj["enableVersioning"])) versioningAlias["enable"] = coreObj["enableVersioning"];
    if (isAsyncFn(coreObj["disableVersioning"])) versioningAlias["disable"] = coreObj["disableVersioning"];
    if (isAsyncFn(coreObj["checkVersion"])) versioningAlias["check"] = coreObj["checkVersion"];
    if (isAsyncFn(coreObj["conditionalUpdate"])) versioningAlias["conditionalUpdate"] = coreObj["conditionalUpdate"];
    if (Object.keys(versioningAlias).length > 0) {
      bindings["versioning"] = versioningAlias;
    }
  }

  bindings["sys"] = bindings["sysschema"];
}

const MAX_PROGRESS_MESSAGE_LEN = 1024;
const NO_PROGRESS_RESULT = Promise.resolve({
  success: false,
  error: "No progress token available in context",
});
const NO_PROGRESS_BINDING = (): Promise<{ success: boolean; error?: string }> =>
  NO_PROGRESS_RESULT;

export function createReportProgressBinding(
  progressToken:
    | string
    | number
    | (() => string | number | undefined)
    | undefined,
): (
  progress: number,
  total?: number,
  message?: string,
) => Promise<{ success: boolean; error?: string }> {
  if (progressToken === undefined) {
    return NO_PROGRESS_BINDING;
  }
  return (
    progress: number,
    total?: number,
    message?: string,
  ): Promise<{ success: boolean; error?: string }> => {
    const resolvedToken =
      typeof progressToken === "function" ? progressToken() : progressToken;
    if (resolvedToken === undefined) {
      return NO_PROGRESS_RESULT;
    }
    try {
      if (typeof progress !== "number" || !Number.isFinite(progress)) {
        return Promise.resolve({ success: false, error: "progress must be a finite number" });
      }
      if (total !== undefined && (typeof total !== "number" || !Number.isFinite(total))) {
        return Promise.resolve({ success: false, error: "total must be a finite number" });
      }
      let safeMessage: string | undefined;
      if (message !== undefined) {
        if (typeof message !== "string") {
          return Promise.resolve({ success: false, error: "message must be a string" });
        }
        const cleaned = sanitizeLogText(message);
        safeMessage =
          cleaned.length > MAX_PROGRESS_MESSAGE_LEN
            ? cleaned.slice(0, MAX_PROGRESS_MESSAGE_LEN) + "...[TRUNCATED]"
            : cleaned;
      }
      const reporter = progressFactory.create(resolvedToken);
      if (!reporter) {
        return Promise.resolve({ success: false, error: "Progress reporter is not available" });
      }
      reporter.report(progress, total, safeMessage);
      return Promise.resolve({ success: true });
    } catch (err) {
      return Promise.resolve({
        success: false,
        error: redactInlineSecrets(err instanceof Error ? err.message : String(err)),
      });
    }
  };
}

/**
 * Build sandbox API bindings with readonly filtering and top-level aliases.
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
  // [INVARIANT]: Must execute after bindTopLevelAliases() so top-level aliases are also swept in readonly mode.
  enforceFailClosedWriteSweep(api, bindings, isReadonly);

  return bindings;
}
