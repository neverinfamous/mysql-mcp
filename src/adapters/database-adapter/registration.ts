import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { logger } from "../../utils/logger.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import type {
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
} from "../../types/index.js";
import type { DatabaseAdapter } from "./database-adapter.js";
import { metrics } from "../../observability/metrics/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeResourceScope } from "../../auth/scope-enforcement.js";
import { hasScope, SCOPES } from "../../auth/scopes.js";
import {
  buildToolOptions,
  checkRuntimeScope,
  executeWithMetrics,
  extractProgressToken,
  formatErrorToolResult,
  formatSuccessToolResult,
} from "./tool-formatting.js";

/**
 * Register all enabled tools with the MCP server
 */
export function registerTools(
  adapter: DatabaseAdapter,
  server: McpServer,
  enabledTools: Set<string>,
  quiet = false,
): void {
  const tools = adapter.getToolDefinitions();
  let registered = 0;

  for (const tool of tools) {
    if (enabledTools.has(tool.name)) {
      registerTool(adapter, server, tool);
      registered++;
    }
  }

  if (!quiet) {
    logger.info(
      `Registered ${registered}/${tools.length} tools from ${adapter.name}`,
    );
  }
}

/**
 * Register a single tool with the MCP server
 */
export function registerTool(
  adapter: DatabaseAdapter,
  server: McpServer,
  tool: ToolDefinition,
): void {
  const toolOptions = buildToolOptions(tool);
  const hasOutputSchema = Boolean(tool.outputSchema);

  server.registerTool(
    tool.name,
    toolOptions,
    async (params: unknown, ctx?: ServerContext) => {
      try {
        const denied = checkRuntimeScope(
          adapter,
          tool.name,
          params,
          hasOutputSchema,
        );
        if (denied !== null) {
          return denied;
        }
        const progressToken = extractProgressToken(ctx);
        const context = adapter.createContext(undefined, server, progressToken);
        const execFn = async (): Promise<
          ReturnType<typeof formatSuccessToolResult>
        > => {
          const result = await tool.handler(params, context);
          return formatSuccessToolResult(result, hasOutputSchema);
        };
        const auditInterceptor = adapter.getAuditInterceptor();
        if (auditInterceptor) {
          return await auditInterceptor.around(
            tool.name,
            params,
            context.requestId,
            execFn,
          );
        }
        return await executeWithMetrics(tool.name, params, execFn);
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        return formatErrorToolResult(errorMessage, hasOutputSchema);
      }
    },
  );
}

/**
 * Register resources with the MCP server
 */
export function registerResources(
  adapter: DatabaseAdapter,
  server: McpServer,
  quiet = false,
): void {
  const resources = adapter.getResourceDefinitions();
  for (const resource of resources) {
    registerResource(adapter, server, resource);
  }
  if (!quiet) {
    logger.info(`Registered ${resources.length} resources from ${adapter.name}`);
  }
}

const immutableResourceTextCache = new WeakMap<object, string>();

function serializeResourceResult(result: unknown): string {
  if (typeof result === "string") return result;
  // [INVARIANT]: Object.isFrozen() is shallow and caches serialized JSON by reference; frozen payloads must not mutate nested objects.
  if (typeof result === "object" && result !== null && Object.isFrozen(result)) {
    const cached = immutableResourceTextCache.get(result);
    if (cached !== undefined) return cached;
    const text = JSON.stringify(result, null, 2);
    immutableResourceTextCache.set(result, text);
    return text;
  }
  return JSON.stringify(result, null, 2);
}

/**
 * Register a single resource with the MCP server
 */
export function registerResource(
  adapter: DatabaseAdapter,
  server: McpServer,
  resource: ResourceDefinition,
): void {
  const resourceMeta: Record<string, unknown> = {
    description: resource.description,
    mimeType: resource.mimeType ?? "application/json",
  };

  if (resource.title) {
    resourceMeta["title"] = resource.title;
  }

  if (resource.annotations) {
    resourceMeta["annotations"] = resource.annotations;
  }

  server.registerResource(
    resource.name,
    resource.uri,
    resourceMeta,
    async (uri: string | URL, _extra?: unknown) => {
      const uriStr = typeof uri === "string" ? uri : uri.toString();
      const authCtx = getAuthContext();
      if (authCtx !== undefined) {
        const authResult = authorizeResourceScope(
          authCtx.scopes,
          uriStr,
          adapter.getDefaultDatabase(),
        );
        if (!authResult.allowed) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            `Forbidden: ${authResult.reason ?? "Insufficient scope for resource"}`,
          );
        }
      }
      metrics.recordResourceRead(uriStr);
      const context = adapter.createContext();
      let result: unknown;
      try {
        result = await resource.handler(uriStr, context);
      } catch (err: unknown) {
        if (err instanceof ProtocolError) throw err;
        throw new Error(sanitizeLogText(err instanceof Error ? err.message : String(err)), { cause: err });
      }

      return {
        contents: [
          {
            uri: uriStr,
            mimeType: resource.mimeType ?? "application/json",
            text: serializeResourceResult(result),
          },
        ],
        ...(resource.ttlMs !== undefined ? { ttlMs: resource.ttlMs } : {}),
        // [BOUNDARY]: Fail-closed "private" default prevents intermediary caching of DB/audit/metrics resources when cacheScope is omitted.
        cacheScope: resource.cacheScope ?? "private",
      };
    },
  );
}

/**
 * Register prompts with the MCP server
 */
export function registerPrompts(
  adapter: DatabaseAdapter,
  server: McpServer,
  quiet = false,
): void {
  const prompts = adapter.getPromptDefinitions();
  for (const prompt of prompts) {
    registerPrompt(adapter, server, prompt);
  }
  if (!quiet) {
    logger.info(`Registered ${prompts.length} prompts from ${adapter.name}`);
  }
}

async function runPromptHandler(
  adapter: DatabaseAdapter,
  prompt: PromptDefinition,
  providedArgs: Record<string, string | undefined> | undefined,
): Promise<{
  messages: {
    role: "user";
    content: { type: "text"; text: string };
  }[];
}> {
  const authCtx = getAuthContext();
  if (authCtx !== undefined && !hasScope(authCtx.scopes, SCOPES.READ)) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      "Forbidden: Reading prompts requires read scope",
    );
  }

  const context = adapter.createContext();
  // [BOUNDARY]: Null-prototype map + FORBIDDEN_PROMPT_KEYS blocks prototype pollution from untrusted MCP prompt args.
  const args: Record<string, string> = {};
  Object.setPrototypeOf(args, null);
  if (typeof providedArgs === "object" && providedArgs !== null) {
    for (const [k, v] of Object.entries(providedArgs)) {
      if (!FORBIDDEN_PROMPT_KEYS.has(k) && typeof v === "string") {
        args[k] = v;
      }
    }
  }

  const requiredArgs = prompt.arguments?.filter((a) => a.required) ?? [];
  const missingArgs = requiredArgs.filter((a) => !args[a.name]);
  if (missingArgs.length > 0) {
    const argList = (prompt.arguments ?? [])
      .map(
        (a) =>
          `- **${a.name}**${a.required ? " (required)" : " (optional)"}: ${a.description}`,
      )
      .join("\n");
    return {
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `# ${prompt.name}\n\n${prompt.description}\n\n## Arguments\n\n${argList}\n\nPlease provide the required arguments to use this prompt.`,
          },
        },
      ],
    };
  }

  let result: unknown;
  try {
    result = await prompt.handler(args, context);
  } catch (err: unknown) {
    if (err instanceof ProtocolError) throw err;
    throw new Error(sanitizeLogText(err instanceof Error ? err.message : String(err)), { cause: err });
  }
  return {
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            typeof result === "string"
              ? result
              : JSON.stringify(result, null, 2),
        },
      },
    ],
  };
}

const MAX_PROMPT_ARG_CHARS = 16_384;
const FORBIDDEN_PROMPT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type PromptArgsZodSchema = z.ZodObject<
  Record<string, z.ZodString | z.ZodOptional<z.ZodString>>
>;
const promptArgsSchemaCache = new WeakMap<PromptDefinition, PromptArgsZodSchema>();

/**
 * Register a single prompt with the MCP server
 */
export function registerPrompt(adapter: DatabaseAdapter, server: McpServer, prompt: PromptDefinition): void {
  if (prompt.arguments && prompt.arguments.length > 0) {
    let argsSchema = promptArgsSchemaCache.get(prompt);
    if (argsSchema === undefined) {
      const shape: Record<string, z.ZodString | z.ZodOptional<z.ZodString>> = {};
      for (const arg of prompt.arguments) {
        shape[arg.name] = arg.required
          ? z.string().min(1).max(MAX_PROMPT_ARG_CHARS).describe(arg.description)
          : z.string().max(MAX_PROMPT_ARG_CHARS).optional().describe(arg.description);
      }
      argsSchema = z.object(shape);
      promptArgsSchemaCache.set(prompt, argsSchema);
    }
    server.registerPrompt(
      prompt.name,
      {
        description: prompt.description,
        argsSchema,
      },
      (providedArgs) => runPromptHandler(adapter, prompt, providedArgs),
    );
    return;
  }

  server.registerPrompt(
    prompt.name,
    {
      description: prompt.description,
    },
    () => runPromptHandler(adapter, prompt, undefined),
  );
}
