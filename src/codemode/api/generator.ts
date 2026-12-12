import type { MySQLAdapter } from "../../adapters/mysql/mysql-adapter/index.js";
import type { ToolDefinition } from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/interceptor.js";
import { METHOD_ALIASES } from "./constants/index.js";
import { normalizeParams, resolveParamConfig } from "./params.js";
import { isReadonlyContextActive, runInReadonlyContext } from "../readonly-context.js";
import { formatHandlerErrorResponse } from "../../adapters/mysql/tools/core/error-helpers.js";

import { z } from "zod";
import { preserveUnknownKeysIfStripMode } from "../../adapters/database-adapter/tool-formatting.js";
import { isRecord } from "../../utils/type-guards.js";

function isZodType(val: unknown): val is z.ZodType {
  return isRecord(val) && typeof val["safeParse"] === "function";
}

const GROUP_PREFIX_MAP: Readonly<Record<string, string>> = {
  shell: "mysqlsh_",
};

const KEEP_PREFIX_GROUPS: ReadonlySet<string> = new Set([
  "fulltext",
  "sysschema",
  "docstore",
  "transactions",
  "cluster",
  "roles",
  "events",
  "replication",
  "vector",
]);

function toRawShape(val: unknown): Record<string, z.ZodType> {
  const shape: Record<string, z.ZodType> = {};
  if (!isRecord(val)) return shape;
  for (const [k, v] of Object.entries(val)) {
    if (isZodType(v)) shape[k] = v;
  }
  return shape;
}

const preservedSchemaCache = new WeakMap<object, z.ZodType>();

function resolveToolValidationSchema(tool: ToolDefinition): z.ZodType | null {
  if (tool.selfValidating === true) return null;
  if (tool.inputSchema !== null && typeof tool.inputSchema === "object") {
    const cached = preservedSchemaCache.get(tool.inputSchema);
    if (cached !== undefined) return cached;
  }
  const rawSchema: z.ZodType = isZodType(tool.inputSchema)
    ? tool.inputSchema
    : z.object(toRawShape(tool.inputSchema));
  const schema = preserveUnknownKeysIfStripMode(rawSchema);
  if (tool.inputSchema !== null && typeof tool.inputSchema === "object") {
    preservedSchemaCache.set(tool.inputSchema, schema);
  }
  return schema;
}

function createToolMethodWrapper(
  adapter: MySQLAdapter,
  groupName: string,
  tool: ToolDefinition,
  methodName: string,
  auditInterceptor: AuditInterceptor | null | undefined,
  isReadonly: boolean,
): (...args: unknown[]) => Promise<unknown> {
  let resolved = false;
  let schema: z.ZodType | null = null;
  let paramConfig: ReturnType<typeof resolveParamConfig> | undefined;

  return async (...args: unknown[]) => {
    if (!resolved) {
      schema = resolveToolValidationSchema(tool);
      paramConfig = resolveParamConfig(methodName, groupName);
      resolved = true;
    }
    const normalizedParams = normalizeParams(methodName, args, groupName, paramConfig) ?? {};

    try {
      let validatedParams: unknown = normalizedParams;
      if (schema !== null) {
        const validationResult = schema.safeParse(normalizedParams);
        if (!validationResult.success) {
          return formatHandlerErrorResponse(validationResult.error);
        }
        validatedParams = validationResult.data;
      }

      const context = adapter.createContext();
      context.isCodeMode = true;

      const needsReadonlyWrapper = isReadonly && !isReadonlyContextActive();

      if (!auditInterceptor) {
        return needsReadonlyWrapper
          ? await runInReadonlyContext(true, () =>
              tool.handler(validatedParams, context),
            )
          : await tool.handler(validatedParams, context);
      }

      // [INVARIANT]: Pass tool.name so BackupManager.shouldSnapshot fires for destructive inner calls, with logAs for Code Mode attribution.
      const executeWithAudit = (): Promise<unknown> =>
        auditInterceptor.around(
          tool.name,
          validatedParams,
          context.requestId,
          () => tool.handler(validatedParams, context),
          { logAs: "mysql_execute_code" },
        );

      return needsReadonlyWrapper
        ? await runInReadonlyContext(true, executeWithAudit)
        : await executeWithAudit();
    } catch (err) {
      return formatHandlerErrorResponse(err);
    }
  };
}

/**
 * Dynamic API generator for tool groups.
 * Creates methods for each tool in the group.
 *
 * When an auditInterceptor is provided, all handler calls are wrapped
 * with audit logging + pre-mutation snapshots so sandbox tool calls are
 * included in the audit trail (~2ms latency per inner tool call).
 */
export function createGroupApi(
  adapter: MySQLAdapter,
  groupName: string,
  tools: ToolDefinition[],
  auditInterceptor?: AuditInterceptor | null,
  isReadonly = false,
  includeHelp = true,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

  for (const tool of tools) {
    const methodName = toolNameToMethodName(tool.name, groupName);
    api[methodName] = createToolMethodWrapper(
      adapter,
      groupName,
      tool,
      methodName,
      auditInterceptor,
      isReadonly,
    );
  }

  const aliases = METHOD_ALIASES[groupName];
  if (aliases !== undefined) {
    for (const [aliasName, canonicalName] of Object.entries(aliases)) {
      if (api[canonicalName] !== undefined && api[aliasName] === undefined) {
        api[aliasName] = api[canonicalName];
      }
    }
  }

  if (includeHelp) {
    let cachedHelp: {
      success: true;
      data: { methods: string[] };
      metrics: { tokenEstimate: number };
    } | null = null;
    api["help"] = () => {
      cachedHelp ??= {
        success: true,
        data: { methods: Object.keys(api) },
        metrics: { tokenEstimate: 20 },
      };
      return Promise.resolve(cachedHelp);
    };
  }

  return api;
}

/**
 * Convert tool name to camelCase method name
 * Examples:
 *   mysql_read_query (core) -> readQuery
 *   mysql_json_extract (json) -> extract
 *   mysql_fulltext_search (fulltext) -> fulltextSearch
 *   mysql_sys_schema_stats (sysschema) -> sysSchemaStats
 */
export function toolNameToMethodName(
  toolName: string,
  groupName: string,
): string {
  let name = toolName.replace(/^mysql_/, "");

  const groupPrefix = GROUP_PREFIX_MAP[groupName] ?? groupName + "_";

  if (!KEEP_PREFIX_GROUPS.has(groupName) && name.startsWith(groupPrefix)) {
    name = name.substring(groupPrefix.length);
  }

  return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}
