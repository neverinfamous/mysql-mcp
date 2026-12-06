/**
 * mysql-mcp - Code Mode Tool: mysql_execute_code
 *
 * MCP tool that executes LLM-generated code in a sandboxed environment
 * with access to all MySQL tools via the mysql.* API.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { isRecord, isAsyncFn } from "../../../../utils/type-guards.js";
import type { MySQLAdapter } from "../../mysql-adapter/index.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  createSandboxPool,
  getDefaultSandboxMode,
  type ISandboxPool,
} from "../../../../codemode/sandbox-factory.js";
import { CodeModeSecurityManager } from "../../../../codemode/security.js";
import type { AuditInterceptor } from "../../../../audit/interceptor.js";
import { createMysqlApi } from "../../../../codemode/api/index.js";
import { createReportProgressBinding } from "../../../../codemode/api/mysql-api/bindings.js";
import { runInReadonlyContext } from "../../../../codemode/readonly-context.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";

import { getAuthContext } from "../../../../auth/auth-context.js";
import {
  formatHandlerErrorResponse,
} from "../core/error-helpers.js";
import {
  ExecuteCodeSchemaBase,
  ExecuteCodeSchema,
  ExecuteCodeOutputSchema,
} from "./schemas.js";

export { ExecuteCodeSchemaBase, ExecuteCodeSchema, ExecuteCodeOutputSchema };

let sandboxPool: ISandboxPool | null = null;
let securityManager: CodeModeSecurityManager | null = null;
let poolInitPromise: Promise<ISandboxPool> | null = null;

interface CachedCodemodeEntry {
  toolsRef: ToolDefinition[];
  auditRef: AuditInterceptor | null;
  excludedRef: ReadonlySet<string>;
  bindings: Record<string, unknown>;
  totalMethods: number;
}

const codemodeBindingsCache = new WeakMap<
  MySQLAdapter,
  { rw?: CachedCodemodeEntry; ro?: CachedCodemodeEntry }
>();

function getIsolationMode(): string {
  const envMode = process.env["CODEMODE_ISOLATION"];
  if (envMode && envMode !== "isolate") {
    logger.warning(`Unsupported CODEMODE_ISOLATION=${envMode}. Using default 'isolate' mode.`, { module: "CODEMODE" as const });
  }
  return getDefaultSandboxMode();
}

function getSecurityManager(): CodeModeSecurityManager {
  securityManager ??= new CodeModeSecurityManager();
  return securityManager;
}

let cleanupGeneration = 0;

async function ensureSandboxPool(): Promise<ISandboxPool> {
  if (sandboxPool) {
    return sandboxPool;
  }
  const gen = cleanupGeneration;
  poolInitPromise ??= (async () => {
    const pool = createSandboxPool(getIsolationMode());
    await pool.initialize();
    if (gen !== cleanupGeneration) {
      pool.dispose();
      throw new Error("Code Mode sandbox pool cleaned up during initialization");
    }
    sandboxPool = pool;
    return pool;
  })().finally(() => {
    poolInitPromise = null;
  });
  return poolInitPromise;
}

const TX_BEGIN_METHODS = new Set(["transactionBegin", "begin", "start"]);
const TX_END_METHODS = new Set([
  "transactionCommit",
  "commit",
  "end",
  "finish",
  "transactionRollback",
  "rollback",
  "cancel",
  "stop",
  "abort",
]);
const ALL_TX_METHOD_KEYS = [...TX_BEGIN_METHODS, ...TX_END_METHODS];

function extractTxIdArg(args: unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string" && first !== "") {
    return first;
  }
  if (isRecord(first)) {
    for (const key of ["transactionId", "txId", "tx", "transaction_id"]) {
      const id = first[key];
      if (typeof id === "string" && id !== "") {
        return id;
      }
    }
  }
  return undefined;
}

interface TxTrackingContext {
  readonly adapter: MySQLAdapter;
  readonly executionTxIds: Set<string>;
  ended: boolean;
}

const txTrackingStorage = new AsyncLocalStorage<TxTrackingContext>();
const progressTokenStorage = new AsyncLocalStorage<string | number | undefined>();

function wrapTxMethod(
  fn: (...args: unknown[]) => Promise<unknown>,
  methodName: string,
  wrappedMap: WeakMap<
    (...args: unknown[]) => Promise<unknown>,
    (...args: unknown[]) => Promise<unknown>
  >,
): (...args: unknown[]) => Promise<unknown> {
  const existing = wrappedMap.get(fn);
  if (existing !== undefined) {
    return existing;
  }
  let wrapped: (...args: unknown[]) => Promise<unknown>;
  if (TX_BEGIN_METHODS.has(methodName)) {
    wrapped = async (...args: unknown[]): Promise<unknown> => {
      const res = await fn(...args);
      const txStore = txTrackingStorage.getStore();
      if (txStore !== undefined && isRecord(res)) {
        const data = res["data"];
        if (isRecord(data)) {
          const txId = data["transactionId"];
          if (typeof txId === "string" && txId !== "") {
            // [INVARIANT]: Roll back transactions resolving after sandbox completion/timeout out-of-band to prevent pooled connection leaks.
            if (txStore.ended) {
              void txStore.adapter
                .rollbackTransaction(txId)
                .catch((rbErr: unknown) => {
                  logger.warning(
                    "Failed to rollback late-started codemode transaction",
                    {
                      txId,
                      error:
                        rbErr instanceof Error ? rbErr.message : String(rbErr),
                    },
                  );
                });
            } else {
              txStore.executionTxIds.add(txId);
            }
          }
        }
      }
      return res;
    };
  } else {
    wrapped = async (...args: unknown[]): Promise<unknown> => {
      const res = await fn(...args);
      const txStore = txTrackingStorage.getStore();
      if (txStore !== undefined) {
        const txId = extractTxIdArg(args);
        if (txId !== undefined) {
          txStore.executionTxIds.delete(txId);
        }
      }
      return res;
    };
  }
  wrappedMap.set(fn, wrapped);
  return wrapped;
}

function wrapCachedTxBindings(bindings: Record<string, unknown>): void {
  const wrappedMap = new WeakMap<
    (...args: unknown[]) => Promise<unknown>,
    (...args: unknown[]) => Promise<unknown>
  >();
  const wrapTarget = (obj: Record<string, unknown>, keys: readonly string[]): void => {
    for (const key of keys) {
      const fn = obj[key];
      if (isAsyncFn(fn)) {
        obj[key] = wrapTxMethod(fn, key, wrappedMap);
      }
    }
  };
  const txGroup = bindings["transactions"];
  if (isRecord(txGroup)) {
    wrapTarget(txGroup, ALL_TX_METHOD_KEYS);
  }
  wrapTarget(bindings, ALL_TX_METHOD_KEYS);
}

async function cleanupExecutionTransactions(
  adapter: MySQLAdapter,
  executionTxIds: Set<string>,
): Promise<void> {
  if (executionTxIds.size === 0) return;
  const active = new Set(adapter.getActiveTransactionIds());
  await Promise.allSettled(
    [...executionTxIds]
      .filter((txId) => active.has(txId))
      .map(async (txId) => {
        try {
          await adapter.rollbackTransaction(txId);
        } catch (err: unknown) {
          logger.warning(
            `Failed to rollback dangling Code Mode transaction '${txId}'`,
            {
              module: "CODEMODE" as const,
              txId,
              error: err instanceof Error ? err.message : String(err),
            },
          );
        }
      }),
  );
}

const EMPTY_EXCLUDED_TOOLS: ReadonlySet<string> = new Set();

function buildValidatedCodemodeBindings(
  adapter: MySQLAdapter,
  readonly: boolean | undefined,
): Record<string, unknown> | null {
  const isRo = readonly === true;
  const toolsRef = adapter.getToolDefinitions();
  const auditRef = adapter.getAuditInterceptor();
  const excludedRef: ReadonlySet<string> =
    typeof adapter.getExcludedTools === "function"
      ? adapter.getExcludedTools()
      : EMPTY_EXCLUDED_TOOLS;
  let adapterCache = codemodeBindingsCache.get(adapter);
  const slotKey = isRo ? "ro" : "rw";
  let cached = adapterCache?.[slotKey];

  // [INVARIANT]: codemodeBindingsCache invalidates by reference identity (toolsRef/auditRef/excludedRef); wrapCachedTxBindings must precede Object.freeze (concurrent-safe via txTrackingStorage).
  if (
    cached?.toolsRef !== toolsRef ||
    cached.auditRef !== auditRef ||
    cached.excludedRef !== excludedRef
  ) {
    const mysqlApi = createMysqlApi(adapter, isRo);
    const bindings = mysqlApi.createSandboxBindings();
    if (!isRo) {
      wrapCachedTxBindings(bindings);
    }
    bindings["reportProgress"] = createReportProgressBinding(
      () => progressTokenStorage.getStore(),
    );
    let totalMethods = 0;
    for (const group of Object.values(bindings)) {
      if (typeof group === "object" && group !== null) {
        totalMethods += Object.keys(group).length;
      }
    }
    Object.freeze(bindings);
    cached = { toolsRef, auditRef, excludedRef, bindings, totalMethods };
    adapterCache ??= {};
    codemodeBindingsCache.set(adapter, adapterCache);
    adapterCache[slotKey] = cached;
  }

  return cached.totalMethods === 0 ? null : cached.bindings;
}

function finalizeCodemodeResult(
  code: string,
  result: Awaited<ReturnType<ISandboxPool["execute"]>>,
  readonly: boolean | undefined,
  clientId: string,
  security: CodeModeSecurityManager,
): Record<string, unknown> {
  let resultBytes = 4; // "null"
  if (result.success && result.result !== undefined) {
    const sanitized = security.sanitizeResultWithBytes(result.result, true, result.resultBytes);
    result.result = sanitized.value;
    resultBytes = sanitized.byteLength;
  }
  if (!result.success) {
    if (result.error !== undefined) {
      result.error = sanitizeLogText(result.error);
    }
    if (result.stack !== undefined) {
      result.stack = sanitizeLogText(result.stack);
    }
  }
  const record = security.createExecutionRecord(code, result, readonly ?? false, clientId);
  security.auditLog(record);

  let logsBytes = 2;
  if (result.logs && result.logs.length > 0) {
    for (const line of result.logs) {
      logsBytes += Buffer.byteLength(line, "utf8") + 3;
    }
  }
  const tokenEstimate = Math.ceil((resultBytes + logsBytes + 20) / 4);

  return {
    ...result,
    metrics: result.metrics !== undefined ? { ...result.metrics, tokenEstimate } : undefined,
    hint: "Tip: Use mysql.help() to list all groups, or mysql.core.help() for group-specific methods.",
  };
}

function withZeroMetricsEstimate<T extends Record<string, unknown>>(payload: T): T & {
  metrics: { wallTimeMs: number; cpuTimeMs: number; memoryUsedMb: number; tokenEstimate: number };
} {
  const withBase = {
    ...payload,
    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0 },
  };
  const tokenEstimate = Math.ceil(Buffer.byteLength(JSON.stringify(withBase), "utf8") / 4);
  return {
    ...payload,
    metrics: { wallTimeMs: 0, cpuTimeMs: 0, memoryUsedMb: 0, tokenEstimate },
  };
}

async function runExecuteCode(
  adapter: MySQLAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  try {
    const { code, readonly, timeout } = ExecuteCodeSchema.parse(params);
    const security = getSecurityManager();

    const claims = getAuthContext()?.claims;
    const sub = typeof claims?.sub === "string" && claims.sub !== "" ? claims.sub : undefined;
    const azpClient =
      typeof claims?.client_id === "string" && claims.client_id !== ""
        ? claims.client_id
        : undefined;
    const clientId = sub ?? azpClient ?? "default";
    if (!(await security.checkRateLimit(clientId))) {
      return withZeroMetricsEstimate({
        success: false,
        error: "Rate limit exceeded. Please wait before executing more code.",
        code: "RATE_LIMIT_ERROR",
        category: "rate_limit",
        recoverable: true,
      });
    }

    const validation = security.validateCode(code);
    if (!validation.valid) {
      return withZeroMetricsEstimate({
        success: false,
        error: `Code validation failed: ${validation.errors.join("; ")}`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      });
    }

    const pool = await ensureSandboxPool();

    const bindings = buildValidatedCodemodeBindings(adapter, readonly);
    if (!bindings) {
      return withZeroMetricsEstimate({
        success: false,
        error:
          "mysql.* API not available: no tool bindings were created. Ensure adapter.getToolDefinitions() returns valid tools.",
        code: "INTERNAL_ERROR",
        category: "internal",
        recoverable: false,
      });
    }

    const txContext: TxTrackingContext = {
      adapter,
      executionTxIds: new Set<string>(),
      ended: false,
    };

    const normalizedCode = validation.normalizedCode ?? code;
    const execOptions = { skipAstValidation: true };
    const runPool = (): Promise<Awaited<ReturnType<ISandboxPool["execute"]>>> =>
      readonly === true
        ? runInReadonlyContext(true, () =>
            pool.execute(normalizedCode, bindings, timeout, execOptions),
          )
        : pool.execute(normalizedCode, bindings, timeout, execOptions);

    let result;
    try {
      result = await txTrackingStorage.run(txContext, () =>
        context.progressToken !== undefined
          ? progressTokenStorage.run(context.progressToken, runPool)
          : runPool(),
      );
    } finally {
      txContext.ended = true;
      await cleanupExecutionTransactions(adapter, txContext.executionTxIds);
    }

    return finalizeCodemodeResult(normalizedCode, result, readonly, clientId, security);
  } catch (err) {
    return formatHandlerErrorResponse(err);
  }
}

export function createExecuteCodeTool(adapter: MySQLAdapter): ToolDefinition {
  return {
    name: "mysql_execute_code",
    title: "MySQL Execute Code",
    description: `Execute TypeScript/JavaScript code in a sandboxed environment with access to all MySQL tools via the mysql.* API.

Available API groups:
- mysql.core: readQuery, writeQuery, listTables, describeTable, createTable, createIndex (12 methods)
- mysql.transactions: begin, commit, rollback, savepoint, execute (7 methods)
- mysql.json: extract, set, insert, remove, contains, keys, merge, diff, stats (17 methods)
- mysql.text: regexpMatch, likeSearch, soundex, substring, concat, collationConvert (6 methods)
- mysql.fulltext: fulltextSearch, fulltextCreate, fulltextBoolean, fulltextExpand (5 methods)
- mysql.performance: explain, explainAnalyze, slowQueries, bufferPoolStats, tableStats (11 methods)
- mysql.optimization: indexRecommendation, queryRewrite, forceIndex, optimizerTrace (4 methods)
- mysql.admin: optimizeTable, analyzeTable, checkTable, repairTable, flushTables, killQuery, serverConfig, appendInsight, auditSearch (9 methods)
- mysql.monitoring: showProcesslist, showStatus, showVariables, innodbStatus, poolStats (7 methods)
- mysql.backup: createDump, exportTable, importData, restoreDump (7 methods)
- mysql.replication: masterStatus, slaveStatus, binlogEvents, gtidStatus, replicationLag (5 methods)
- mysql.partitioning: partitionInfo, addPartition, dropPartition, reorganizePartition (4 methods)
- mysql.schema: listSchemas, createView, listFunctions, listTriggers (12 methods)
- mysql.events: eventCreate, eventAlter, eventDrop, eventList, schedulerStatus (6 methods)
- mysql.sysschema: sysSchemaStats, sysStatementSummary, sysIoSummary (8 methods)
- mysql.stats: descriptive, percentiles, correlation, regression, timeSeries, histogram (20 methods)
- mysql.spatial: distance, distanceSphere, point, polygon, buffer (12 methods)
- mysql.security: sslStatus, userPrivileges, audit, sensitiveTables (9 methods)
- mysql.cluster: clusterStatus, grStatus, grMembers, clusterTopology (10 methods)
- mysql.roles: roleCreate, roleGrant, roleAssign, roleList (8 methods)
- mysql.docstore: docCreateCollection, docFind, docAdd, docModify (9 methods)
- mysql.router: routerStatus, routerRoutes, routerRouteHealth (9 methods)
- mysql.proxysql: status, runtimeStatus, servers, connectionPool, queryRules, commands (11 methods)
- mysql.shell: version, checkUpgrade, runScript, exportTable, importTable, dumpInstance (10 methods)
- mysql.introspection: dependencyGraph, topologicalSort, cascadeSimulator, migrationRisks (6 methods)
- mysql.migration: init, record, apply, rollback, history, status (6 methods)
- mysql.vector: vectorStore, vectorSearch, vectorHybridSearch, vectorCreateIndex (11 methods)

Example:
\`\`\`javascript
const tables = await mysql.core.listTables();
const results = [];
for (const t of tables.tables) {
    const count = await mysql.core.readQuery(\`SELECT COUNT(*) as n FROM \\\`\${t.name}\\\`\`);
    results.push({ table: t.name, rows: count.rows[0].n });
}
return results;
\`\`\``,
    group: "codemode",
    inputSchema: ExecuteCodeSchemaBase,
    outputSchema: ExecuteCodeOutputSchema,
    requiredScopes: ["admin"],
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
      sensitiveHint: true,
    },
    handler: (params: unknown, context: RequestContext) =>
      runExecuteCode(adapter, params, context),
  };
}

/** Get all Code Mode tools. */
export function getCodeModeTools(adapter: MySQLAdapter): ToolDefinition[] {
  return [createExecuteCodeTool(adapter)];
}

/** Cleanup Code Mode resources (call on server shutdown). */
export function cleanupCodeMode(): void {
  cleanupGeneration++;
  poolInitPromise = null;
  if (sandboxPool) {
    sandboxPool.dispose();
    sandboxPool = null;
  }
  if (securityManager) {
    securityManager.destroy();
    securityManager = null;
  }
}
