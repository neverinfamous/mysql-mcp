/**
 * mysql-mcp - Tool Formatting & Runtime Guard Helpers
 *
 * Schema patching, result formatting with accurate _meta.tokenEstimate,
 * runtime OAuth scope enforcement, and metrics/audit execution helpers.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { logger } from "../../utils/logger.js";
import { metrics } from "../../observability/metrics/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeToolCallScope } from "../../auth/scope-enforcement.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  escapeSinglePercent,
  sanitizeLogText,
  sanitizeLogValue,
  stripControlCharsDeep,
  isPayloadSanitized,
} from "../../utils/log-sanitizer.js";
import type { ToolDefinition } from "../../types/index.js";
import { estimateObjectBytes } from "../../utils/tokens.js";
import type { DatabaseAdapter } from "./database-adapter.js";

interface StandardLike {
  jsonSchema: {
    input: () => Record<string, unknown>;
    output?: () => Record<string, unknown>;
  };
}

function isStandardLike(val: unknown): val is StandardLike {
  if (!isRecord(val)) return false;
  const js = val["jsonSchema"];
  return isRecord(js) && typeof js["input"] === "function";
}

function stripAdditionalProperties(obj: unknown): void {
  if (Array.isArray(obj)) {
    obj.forEach(stripAdditionalProperties);
    return;
  }
  if (!isRecord(obj)) return;
  const rec = obj;
  if (rec["type"] === "object" && rec["additionalProperties"] === false) {
    delete rec["additionalProperties"];
  }
  for (const key of Object.keys(rec)) {
    stripAdditionalProperties(rec[key]);
  }
}

/**
 * Patches a Zod schema's ~standard JSON Schema input/output generators
 * to remove `additionalProperties: false` that would block MCP SDK `_meta` injection.
 */
export function patchSchemaForMcp<T extends z.ZodType>(schema: T): T {
  const std: unknown = Reflect.get(schema, "~standard");
  if (!isStandardLike(std)) return schema;
  const original = std;

  let cachedInput: Record<string, unknown> | null = null;
  let cachedOutput: Record<string, unknown> | null = null;

  function cloneAndStrip(raw: Record<string, unknown>): Record<string, unknown> {
    const clonedRaw: unknown = structuredClone(raw);
    const cloned: Record<string, unknown> = isRecord(clonedRaw) ? clonedRaw : {};
    stripAdditionalProperties(cloned);
    return cloned;
  }

  function getPatchedInput(): Record<string, unknown> {
    cachedInput ??= cloneAndStrip(original.jsonSchema.input());
    return cachedInput;
  }

  function getPatchedOutput(): Record<string, unknown> {
    if (original.jsonSchema.output === undefined) {
      return getPatchedInput();
    }
    cachedOutput ??= cloneAndStrip(original.jsonSchema.output());
    return cachedOutput;
  }

  let cachedStandard: Record<string, unknown> | undefined;
  return new Proxy(schema, {
    get(target, prop, receiver): unknown {
      if (prop === "~standard") {
        if (cachedStandard !== undefined) {
          return cachedStandard;
        }
        const existing: unknown = Reflect.get(target, prop, receiver);
        cachedStandard = {
          ...(isRecord(existing) ? existing : {}),
          jsonSchema: {
            input: () => getPatchedInput(),
            output: () => getPatchedOutput(),
          },
        };
        return cachedStandard;
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (prop === "~standard") return true;
      return Reflect.has(target, prop);
    },
  });
}

/**
 * [BOUNDARY]: Convert plain default-strip `z.object()` input schemas to `.loose()` at MCP
 * registration time so the SDK does not silently strip unknown/hallucinated
 * keys before the handler's `.strict()` parser can reject them (matching Code
 * Mode validation parity). Existing `.strict()` and `.loose()` schemas are
 * preserved as-is; JSON Schema output remains clean via `patchSchemaForMcp`.
 */
export function preserveUnknownKeysIfStripMode(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodObject && schema.def.catchall === undefined) {
    return schema.loose();
  }
  return schema;
}

const toolOptionsCache = new WeakMap<ToolDefinition, Record<string, unknown>>();

/** Build MCP registration options for a tool definition */
export function buildToolOptions(
  tool: ToolDefinition,
): Record<string, unknown> {
  const cached = toolOptionsCache.get(tool);
  if (cached !== undefined) {
    return cached;
  }
  const toolOptions: Record<string, unknown> = {
    description: tool.description,
  };
  if (tool.title) {
    toolOptions["title"] = tool.title;
  }
  if (tool.annotations) {
    toolOptions["annotations"] = tool.annotations;
  }
  if (tool.inputSchema !== undefined) {
    const rawSchema =
      tool.inputSchema instanceof z.ZodType
        ? tool.inputSchema
        : z.object(tool.inputSchema);
    toolOptions["inputSchema"] = patchSchemaForMcp(
      preserveUnknownKeysIfStripMode(rawSchema),
    );
  }
  if (tool.outputSchema !== undefined) {
    toolOptions["outputSchema"] = patchSchemaForMcp(tool.outputSchema);
  }
  toolOptionsCache.set(tool, toolOptions);
  return toolOptions;
}

/** Extract optional progress token from SDK request context */
export function extractProgressToken(
  ctx: unknown,
): string | number | undefined {
  if (typeof ctx !== "object" || ctx === null || !("mcpReq" in ctx)) {
    return undefined;
  }
  const req: unknown = ctx.mcpReq;
  const meta: unknown = isRecord(req) ? req["_meta"] : undefined;
  const pt: unknown = isRecord(meta) ? meta["progressToken"] : undefined;
  return typeof pt === "string" || typeof pt === "number" ? pt : undefined;
}

const resultTokenEstimateCache = new WeakMap<CallToolResult, number>();

function serializeWithTokenEstimate(
  payload: Record<string, unknown>,
  pretty: boolean,
): { text: string; tokenEstimate: number } {
  const indent = pretty ? 2 : undefined;
  let normalized: Record<string, unknown> = payload;
  if (Object.hasOwn(payload, "_meta")) {
    normalized = {};
    for (const k in payload) {
      if (k !== "_meta" && Object.hasOwn(payload, k)) {
        normalized[k] = payload[k];
      }
    }
  }
  // [INVARIANT]: _meta must stay last in the spread so lastIndexOf patches the envelope tokenEstimate in a single JSON.stringify pass.
  const initial = JSON.stringify(
    { ...normalized, _meta: { tokenEstimate: 0 } },
    null,
    indent,
  );
  const tokenEstimate = Math.ceil(Buffer.byteLength(initial, "utf8") / 4);
  const needle = pretty ? '"tokenEstimate": 0' : '"tokenEstimate":0';
  const idx = initial.lastIndexOf(needle);
  if (idx === -1) return { text: initial, tokenEstimate };
  const prefix = pretty ? '"tokenEstimate": ' : '"tokenEstimate":';
  const text = `${initial.slice(0, idx)}${prefix}${String(tokenEstimate)}${initial.slice(idx + needle.length)}`;
  return { text, tokenEstimate };
}

/** Format a tool handler return value into MCP CallToolResult */
function sanitizeToolRecord(
  result: Record<string, unknown>,
  isError: boolean,
): Record<string, unknown> {
  if (isPayloadSanitized(result)) return result;
  if (!isError) {
    const stripped = stripControlCharsDeep(result);
    return isRecord(stripped) ? stripped : result;
  }
  const sanitized: Record<string, unknown> = { ...result };
  if (typeof sanitized["error"] === "string") {
    sanitized["error"] = escapeSinglePercent(sanitizeLogText(sanitized["error"]));
  }
  if (typeof sanitized["suggestion"] === "string") {
    sanitized["suggestion"] = sanitizeLogText(sanitized["suggestion"]);
  }
  if (sanitized["details"] !== undefined) {
    const safeDetails = sanitizeLogValue(sanitized["details"]);
    if (isRecord(safeDetails)) sanitized["details"] = safeDetails;
  }
  return sanitized;
}

export function formatSuccessToolResult(
  result: unknown,
  hasOutputSchema: boolean,
): CallToolResult {
  if (isRecord(result)) {
    const isError = result["success"] === false;
    const payload = sanitizeToolRecord(result, isError);
    const { text: finalText, tokenEstimate } = serializeWithTokenEstimate(
      payload,
      true,
    );
    const formatted: CallToolResult = {
      content: [{ type: "text", text: finalText }],
      ...(hasOutputSchema ? { structuredContent: payload } : {}),
      ...(isError ? { isError: true } : {}),
    };
    resultTokenEstimateCache.set(formatted, tokenEstimate);
    return formatted;
  }
  const safeNonRecord = stripControlCharsDeep(result);
  return {
    content: [
      {
        type: "text",
        text:
          typeof safeNonRecord === "string"
            ? safeNonRecord
            : JSON.stringify(safeNonRecord, null, 2),
      },
    ],
  } satisfies CallToolResult;
}

/** Format an error into MCP CallToolResult */
export function formatErrorToolResult(
  errorMessage: string,
  hasOutputSchema: boolean,
  code = "INTERNAL_ERROR",
  category = "internal",
  suggestion?: string,
): CallToolResult {
  const safeMessage = escapeSinglePercent(sanitizeLogText(errorMessage));
  const errorResult = {
    success: false,
    error: safeMessage,
    code,
    category,
    ...(suggestion !== undefined ? { suggestion: sanitizeLogText(suggestion) } : {}),
    recoverable: false,
  };
  const { text: finalText, tokenEstimate } = serializeWithTokenEstimate(
    errorResult,
    false,
  );
  const formatted: CallToolResult = hasOutputSchema
    ? {
        content: [{ type: "text", text: finalText }],
        structuredContent: errorResult,
        isError: true,
      }
    : {
        content: [{ type: "text", text: finalText }],
        isError: true,
      };
  resultTokenEstimateCache.set(formatted, tokenEstimate);
  return formatted;
}

/** Check runtime OAuth scope when an AsyncLocalStorage auth context is active */
export function checkRuntimeScope(
  adapter: DatabaseAdapter,
  toolName: string,
  params: unknown,
  hasOutputSchema: boolean,
): CallToolResult | null {
  const authContext = getAuthContext();
  if (authContext === undefined) {
    return null;
  }
  const authResult = authorizeToolCallScope(
    authContext.scopes,
    toolName,
    params,
    adapter.getDefaultDatabase(),
  );
  if (authResult.allowed) {
    return null;
  }
  const reason =
    authResult.reason ??
    `Insufficient scope. Required: ${authResult.requiredScope}`;
  logger.warn(`Insufficient scope at tool boundary for ${toolName}`, {
    module: "AUTH",
    operation: "tool-scope-check",
    entityId: toolName,
  });
  return formatErrorToolResult(
    reason,
    hasOutputSchema,
    "INSUFFICIENT_SCOPE",
    "auth",
    `Request an OAuth token with the '${authResult.requiredScope}' scope.`,
  );
}

/** Execute tool callback while recording standalone metrics when auditing is off */
export async function executeWithMetrics(
  toolName: string,
  params: unknown,
  execFn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  const startTime = Date.now();
  let success = false;
  let tokens: number;
  let completionTokens = 0;
  let errorType: string | undefined;
  let errorCategory: string | undefined;

  if (params === undefined || params === null) {
    tokens = 13;
  } else {
    tokens = Math.ceil(estimateObjectBytes(params) / 4) + 12;
  }

  try {
    const result = await execFn();
    success = !result.isError;
    if (success) {
      const cachedEstimate = resultTokenEstimateCache.get(result);
      if (cachedEstimate !== undefined) {
        completionTokens = cachedEstimate;
      } else {
        const first = result.content?.[0];
        completionTokens =
          first?.type === "text"
            ? Math.ceil(Buffer.byteLength(first.text, "utf8") / 4)
            : 0;
      }
    }
    return result;
  } catch (error: unknown) {
    errorType = error instanceof Error ? error.name : "UnknownError";
    errorCategory = "Internal";
    throw error;
  } finally {
    const durationMs = Date.now() - startTime;
    metrics.recordToolCall(
      toolName,
      durationMs,
      success,
      tokens,
      completionTokens,
      errorType,
      errorCategory,
    );
  }
}
