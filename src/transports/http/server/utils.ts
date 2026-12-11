import type { ServerResponse } from "node:http";
import type { AuthenticatedContext } from "../../../auth/middleware.js";
import {
  authorizeResourceScope,
  authorizeToolCallScope,
} from "../../../auth/scope-enforcement.js";
import { hasScope, SCOPES } from "../../../auth/scopes.js";
import { InsufficientScopeError } from "../../../auth/errors.js";
import { logger } from "../../../utils/logger.js";
import { isRecord } from "../../../utils/type-guards.js";
import { formatOAuthError } from "../../../auth/middleware.js";

/**
 * Check if a path is public (bypasses authentication)
 */
export function isPublicPath(
  pathname: string,
  publicPaths: string[] = [],
): boolean {
  for (const pattern of publicPaths) {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -2);
      if (prefix === "") {
        return pathname.startsWith("/");
      }
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        return true;
      }
    } else if (pattern === pathname) {
      return true;
    }
  }
  return false;
}

interface JsonRpcMessageLike {
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown; uri?: unknown };
}

function writeForbiddenResponse(
  res: ServerResponse,
  error: InsufficientScopeError,
  extraFields?: Record<string, unknown>,
): void {
  const { status, wwwAuthenticate, body } = formatOAuthError(error);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (wwwAuthenticate !== undefined && wwwAuthenticate !== "") {
    headers["WWW-Authenticate"] = wwwAuthenticate;
  }
  res.writeHead(status, headers);
  res.end(
    JSON.stringify(extraFields !== undefined ? { ...body, ...extraFields } : body),
  );
}

function checkResourceReadScope(
  msg: JsonRpcMessageLike,
  authContext: AuthenticatedContext,
  res: ServerResponse,
  defaultDatabase?: string,
): boolean {
  const uri = typeof msg.params?.uri === "string" ? msg.params.uri : "";
  const result = authorizeResourceScope(
    authContext.scopes,
    uri,
    defaultDatabase,
  );
  if (!result.allowed) {
    writeForbiddenResponse(
      res,
      new InsufficientScopeError([result.requiredScope], result.reason),
    );
    return false;
  }
  return true;
}

function checkToolCallScope(
  msg: JsonRpcMessageLike,
  authContext: AuthenticatedContext,
  res: ServerResponse,
  defaultDatabase?: string,
): boolean {
  const toolName =
    typeof msg.params?.name === "string" ? msg.params.name : "";
  const result = authorizeToolCallScope(
    authContext.scopes,
    toolName,
    msg.params?.arguments,
    defaultDatabase,
  );
  if (!result.allowed) {
    const error = new InsufficientScopeError(
      [result.requiredScope],
      result.reason,
    );
    logger.warn(`Insufficient scope for tool: ${toolName}`, {
      module: "AUTH",
      operation: "scope-check",
      entityId: toolName,
    });
    writeForbiddenResponse(res, error, { tool: toolName });
    return false;
  }
  return true;
}

function checkSingleRpcMessage(
  msg: JsonRpcMessageLike,
  authContext: AuthenticatedContext,
  res: ServerResponse,
  defaultDatabase?: string,
): boolean {
  if (msg.method === "tools/call") {
    return checkToolCallScope(msg, authContext, res, defaultDatabase);
  } else if (
    msg.method === "resources/read" ||
    msg.method === "resources/directory/read" ||
    msg.method === "resources/subscribe" ||
    msg.method === "resources/unsubscribe"
  ) {
    return checkResourceReadScope(msg, authContext, res, defaultDatabase);
  } else if (
    msg.method === "prompts/get" &&
    !hasScope(authContext.scopes, SCOPES.READ)
  ) {
    const error = new InsufficientScopeError(
      [SCOPES.READ],
      "Reading prompts requires read scope",
    );
    writeForbiddenResponse(res, error);
    return false;
  } else if (
    typeof msg.method === "string" &&
    msg.method.startsWith("skills/") &&
    !hasScope(authContext.scopes, SCOPES.READ)
  ) {
    const error = new InsufficientScopeError(
      [SCOPES.READ],
      "Bundled skills require read scope",
    );
    writeForbiddenResponse(res, error);
    return false;
  }
  return true;
}

/**
 * Check if the authenticated context has the required scope for a tool call
 * or privileged resource read, supporting single JSON-RPC objects and batch arrays.
 * Returns true if authorized, false if unauthorized (and sends response).
 */
export function checkToolScope(
  body: unknown,
  authContext: AuthenticatedContext,
  res: ServerResponse,
  defaultDatabase?: string,
): boolean {
const MAX_RPC_BATCH_SIZE = 100;

  // [BOUNDARY]: JSON-RPC batches cap at 100 items and fail closed on the first unauthorized item pre-SDK.
  if (Array.isArray(body)) {
    if (body.length > MAX_RPC_BATCH_SIZE) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: {
            code: -32600,
            message: `JSON-RPC batch size exceeds maximum of ${String(MAX_RPC_BATCH_SIZE)}`,
          },
          id: null,
        }),
      );
      return false;
    }
    if (
      body.length === 0 ||
      body.some(
        (item) => typeof item !== "object" || item === null || Array.isArray(item),
      )
    ) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32600, message: "Invalid JSON-RPC batch request" },
          id: null,
        }),
      );
      return false;
    }
    for (const item of body) {
      const entry: unknown = item;
      if (
        !isRecord(entry) ||
        !checkSingleRpcMessage(entry, authContext, res, defaultDatabase)
      ) {
        return false;
      }
    }
    return true;
  }

  if (typeof body !== "object" || body === null) {
    return true;
  }

  return checkSingleRpcMessage(
    body,
    authContext,
    res,
    defaultDatabase,
  );
}
