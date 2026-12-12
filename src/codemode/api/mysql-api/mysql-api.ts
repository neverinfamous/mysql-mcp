import type { MySQLAdapter } from "../../../adapters/mysql/mysql-adapter/index.js";
import type { ToolDefinition, RequestContext } from "../../../types/index.js";
import type { AuditInterceptor } from "../../../audit/interceptor.js";
import { toolNameToMethodName, createGroupApi } from "../generator.js";
import { METHOD_ALIASES } from "../constants/index.js";
import { buildSandboxBindings } from "./bindings.js";
import { WRITE_ONLY_GROUPS } from "./readonly-filter.js";
import { isAsyncFn as isAsyncFnImported } from "../../../utils/type-guards.js";
const localIsAsyncFn = isAsyncFnImported;

type GroupApiRecord = Record<string, (...args: unknown[]) => Promise<unknown>>;
type AsyncMethodFn = (...args: unknown[]) => Promise<unknown>;

function createWriteOnlyGroupStub(name: string, groupTools: ToolDefinition[]): GroupApiRecord {
  const stubGroup: GroupApiRecord = {};
  for (const tool of groupTools) {
    stubGroup[toolNameToMethodName(tool.name, name)] = () => Promise.resolve(undefined);
  }
  const aliases = METHOD_ALIASES[name];
  if (aliases) {
    for (const [alias, canonical] of Object.entries(aliases)) {
      if (Object.hasOwn(stubGroup, canonical)) {
        stubGroup[alias] = () => Promise.resolve(undefined);
      }
    }
  }
  return stubGroup;
}

/**
 * Fail-closed check: tools are treated as write-capable unless explicitly
 * annotated with `readOnlyHint: true`.
 */
export function isMysqlWriteTool(tool: ToolDefinition): boolean {
  return tool.annotations?.readOnlyHint !== true;
}

/**
 * Main API class exposing all tool groups
 */
export class MysqlApi {
  readonly core: GroupApiRecord;
  readonly transactions: GroupApiRecord;
  readonly json: GroupApiRecord;
  readonly text: GroupApiRecord;
  readonly fulltext: GroupApiRecord;
  readonly performance: GroupApiRecord;
  readonly optimization: GroupApiRecord;
  readonly admin: GroupApiRecord;
  readonly monitoring: GroupApiRecord;
  readonly backup: GroupApiRecord;
  readonly replication: GroupApiRecord;
  readonly partitioning: GroupApiRecord;
  readonly router: GroupApiRecord;
  readonly proxysql: GroupApiRecord;
  readonly shell: GroupApiRecord;
  readonly schema: GroupApiRecord;
  readonly events: GroupApiRecord;
  readonly sysschema: GroupApiRecord;
  readonly stats: GroupApiRecord;
  readonly spatial: GroupApiRecord;
  readonly security: GroupApiRecord;
  readonly cluster: GroupApiRecord;
  readonly roles: GroupApiRecord;
  readonly docstore: GroupApiRecord;
  readonly introspection: GroupApiRecord;
  readonly migration: GroupApiRecord;
  readonly vector: GroupApiRecord;

  private readonly toolsByGroup: Map<string, ToolDefinition[]>;
  private readonly writeMethodsByGroup: Map<string, Set<string>>;
  private readonly writeFnSet: Set<AsyncMethodFn>;
  private readonly isReadonly: boolean;
  public readonly baseContext: RequestContext | undefined;
  private cachedHelpResult: {
    success: true;
    data: { groups: Record<string, string[]> };
    metrics: { tokenEstimate: number };
  } | null = null;

  constructor(
    adapter: MySQLAdapter,
    readonly?: boolean,
    context?: RequestContext,
  ) {
    const ro = readonly ?? false;
    this.isReadonly = ro;
    this.baseContext = context;

    // [INVARIANT]: Filter adapter.getExcludedTools() before groupTools() so --tool-filter exclusions cannot be bypassed in Code Mode.
    const excludedTools: ReadonlySet<string> =
      typeof adapter.getExcludedTools === "function"
        ? adapter.getExcludedTools()
        : new Set<string>();
    const allTools =
      excludedTools.size > 0
        ? adapter.getToolDefinitions().filter((t) => !excludedTools.has(t.name))
        : adapter.getToolDefinitions();
    this.toolsByGroup = this.groupTools(allTools);
    this.writeMethodsByGroup = new Map();
    this.writeFnSet = new Set();

    const audit: AuditInterceptor | null = adapter.getAuditInterceptor();
    const buildGroup = (name: string): GroupApiRecord => {
      const groupTools = this.toolsByGroup.get(name) ?? [];
      if (ro && WRITE_ONLY_GROUPS.has(name)) {
        return createWriteOnlyGroupStub(name, groupTools);
      }
      return createGroupApi(adapter, name, groupTools, audit, ro, false);
    };

    this.core = buildGroup("core");
    this.transactions = buildGroup("transactions");
    this.json = buildGroup("json");
    this.text = buildGroup("text");
    this.fulltext = buildGroup("fulltext");
    this.performance = buildGroup("performance");
    this.optimization = buildGroup("optimization");
    this.admin = buildGroup("admin");
    this.monitoring = buildGroup("monitoring");
    this.backup = buildGroup("backup");
    this.replication = buildGroup("replication");
    this.partitioning = buildGroup("partitioning");
    this.router = buildGroup("router");
    this.proxysql = buildGroup("proxysql");
    this.shell = buildGroup("shell");
    this.schema = buildGroup("schema");
    this.events = buildGroup("events");
    this.sysschema = buildGroup("sysschema");
    this.stats = buildGroup("stats");
    this.spatial = buildGroup("spatial");
    this.security = buildGroup("security");
    this.cluster = buildGroup("cluster");
    this.roles = buildGroup("roles");
    this.docstore = buildGroup("docstore");
    this.introspection = buildGroup("introspection");
    this.migration = buildGroup("migration");
    this.vector = buildGroup("vector");

    // Populate dynamic fail-closed write method & function-reference registries
    for (const tool of allTools) {
      if (tool.group === "codemode" || !isMysqlWriteTool(tool)) {
        continue;
      }
      const methodName = toolNameToMethodName(tool.name, tool.group);
      let groupSet = this.writeMethodsByGroup.get(tool.group);
      if (!groupSet) {
        groupSet = new Set<string>();
        this.writeMethodsByGroup.set(tool.group, groupSet);
      }
      groupSet.add(methodName);

      const groupObj: unknown = Reflect.get(this, tool.group);
      if (typeof groupObj === "object" && groupObj !== null) {
        const fn: unknown = Reflect.get(groupObj, methodName);
        if (localIsAsyncFn(fn)) {
          this.writeFnSet.add(fn);
        }
      }
    }
  }

  /**
   * Return fail-closed map of group -> canonical write method names derived from `readOnlyHint !== true`.
   */
  getWriteMethodsByGroup(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.writeMethodsByGroup;
  }

  /**
   * Return set of unguarded write handler function references for fail-closed identity sweeping.
   */
  getWriteFnRegistry(): ReadonlySet<AsyncMethodFn> {
    return this.writeFnSet;
  }

  private groupTools(tools: ToolDefinition[]): Map<string, ToolDefinition[]> {
    const grouped = new Map<string, ToolDefinition[]>();
    for (const tool of tools) {
      const group = tool.group;
      const existing = grouped.get(group);
      if (existing) {
        existing.push(tool);
      } else {
        grouped.set(group, [tool]);
      }
    }
    return grouped;
  }

  getAvailableGroups(): Record<string, number> {
    const groups: Record<string, number> = {};
    for (const [group, tools] of this.toolsByGroup) {
      groups[group] = tools.length;
    }
    return groups;
  }

  getGroupMethods(groupName: string): string[] {
    const groupApi: unknown = Reflect.get(this, groupName);
    if (typeof groupApi === "object" && groupApi !== null) {
      return Object.keys(groupApi);
    }
    return [];
  }

  help(): {
    success: true;
    data: { groups: Record<string, string[]> };
    metrics: { tokenEstimate: number };
  } {
    if (this.cachedHelpResult) {
      return this.cachedHelpResult;
    }
    const result: Record<string, string[]> = {};
    for (const [group, tools] of this.toolsByGroup) {
      if (group === "codemode") continue;
      result[group] = tools.map((t) => toolNameToMethodName(t.name, group));
    }
    this.cachedHelpResult = {
      success: true,
      data: { groups: result },
      metrics: { tokenEstimate: 50 },
    };
    return this.cachedHelpResult;
  }

  createSandboxBindings(): Record<string, unknown> {
    return buildSandboxBindings(this, this.isReadonly);
  }
}

export function createMysqlApi(
  adapter: MySQLAdapter,
  readonly?: boolean,
  context?: RequestContext,
): MysqlApi {
  return new MysqlApi(adapter, readonly, context);
}
