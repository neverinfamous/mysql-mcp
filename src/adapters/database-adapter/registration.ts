import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { logger } from "../../utils/logger.js";
import type {
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
} from "../../types/index.js";
import type { DatabaseAdapter } from "./database-adapter.js";
import { metrics } from "../../observability/metrics/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { hasScope, SCOPES } from "../../auth/scopes.js";
import { authorizeToolCallScope } from "../../auth/scope-enforcement.js";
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
): void {
  const tools = adapter.getToolDefinitions();
  let registered = 0;

  for (const tool of tools) {
    if (enabledTools.has(tool.name)) {
      registerTool(adapter, server, tool);
      registered++;
    }
  }

  logger.info(
    `Registered ${registered}/${tools.length} tools from ${adapter.name}`,
  );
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
    async (params: unknown, ctx?: unknown) => {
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
): void {
  const resources = adapter.getResourceDefinitions();
  for (const resource of resources) {
    registerResource(adapter, server, resource);
  }
  logger.info(`Registered ${resources.length} resources from ${adapter.name}`);
}

/**
 * Register a single resource with the MCP server
 */
export function registerResource(
  adapter: DatabaseAdapter,
  server: McpServer,
  resource: ResourceDefinition,
): void {
  // Build resource metadata with MCP 2025-11-25 enhancements
  const resourceMeta: Record<string, unknown> = {
    description: resource.description,
    mimeType: resource.mimeType ?? "application/json",
  };

  // Add title if provided
  if (resource.title) {
    resourceMeta["title"] = resource.title;
  }

  // Add annotations for AI clients (audience, priority, lastModified)
  if (resource.annotations) {
    resourceMeta["annotations"] = resource.annotations;
  }

  server.registerResource(
    resource.name,
    resource.uri,
    resourceMeta,
    async (uri: string | URL, _extra?: unknown) => {
      const authCtx = getAuthContext();
      if (authCtx !== undefined) {
        const uriStr = uri.toString();
        if (uriStr === "mysql://audit" && !hasScope(authCtx.scopes, SCOPES.ADMIN)) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            "Forbidden: mysql://audit requires admin scope",
          );
        }
        if (!hasScope(authCtx.scopes, SCOPES.READ)) {
          throw new ProtocolError(
            ProtocolErrorCode.InvalidRequest,
            "Forbidden: Reading MCP resources requires read scope",
          );
        }
        if (
          uriStr === "mysql://schema" ||
          uriStr === "mysql://tables" ||
          uriStr === "mysql://indexes" ||
          uriStr === "mysql://events" ||
          uriStr === "mysql://spatial" ||
          uriStr === "mysql://docstore"
        ) {
          const authResult = authorizeToolCallScope(
            authCtx.scopes,
            "mysql_list_tables",
            {},
            adapter.getDefaultDatabase(),
          );
          if (!authResult.allowed) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidRequest,
              authResult.reason ?? "Forbidden: Insufficient database scope for resource",
            );
          }
        }
      }
      metrics.recordResourceRead(uri.toString());
      const context = adapter.createContext();
      const result = await resource.handler(uri.toString(), context);
      
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: resource.mimeType ?? "application/json",
            text:
              typeof result === "string"
                ? result
                : JSON.stringify(result, null, 2),
          },
        ],
        ...(resource.ttlMs !== undefined ? { ttlMs: resource.ttlMs } : {}),
        ...(resource.cacheScope !== undefined ? { cacheScope: resource.cacheScope } : {}),
      };
    },
  );
}

/**
 * Register prompts with the MCP server
 */
export function registerPrompts(adapter: DatabaseAdapter, server: McpServer): void {
  const prompts = adapter.getPromptDefinitions();
  for (const prompt of prompts) {
    registerPrompt(adapter, server, prompt);
  }
  logger.info(`Registered ${prompts.length} prompts from ${adapter.name}`);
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
  const context = adapter.createContext();
  const args: Record<string, string> = {};
  if (typeof providedArgs === "object" && providedArgs !== null) {
    for (const [k, v] of Object.entries(providedArgs)) {
      if (typeof v === "string") {
        args[k] = v;
      }
    }
  }

  // Check for missing required arguments
  const requiredArgs = prompt.arguments?.filter((a) => a.required) ?? [];
  const missingArgs = requiredArgs.filter((a) => !args[a.name]);
  if (missingArgs.length > 0) {
    // Return a helpful guide listing expected arguments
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

  const result = await prompt.handler(args, context);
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

/**
 * Register a single prompt with the MCP server
 */
export function registerPrompt(adapter: DatabaseAdapter, server: McpServer, prompt: PromptDefinition): void {
  if (prompt.arguments && prompt.arguments.length > 0) {
    const shape: Record<string, z.ZodOptional<z.ZodString>> = {};
    for (const arg of prompt.arguments) {
      shape[arg.name] = z.string().optional().describe(arg.description);
    }
    const argsSchema = z.object(shape);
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
