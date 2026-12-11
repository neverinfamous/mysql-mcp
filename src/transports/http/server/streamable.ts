import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isInitializeRequest } from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { AuthenticatedContext } from "../../../auth/middleware.js";
import { runWithAuthContext } from "../../../auth/auth-context.js";
import { logger } from "../../../utils/logger.js";
import { metrics } from "../../../observability/metrics/index.js";
import { PayloadTooLargeError, readBody } from "../security.js";
import { SESSION_ABSOLUTE_TTL_MS } from "../types.js";
import type { SessionManager } from "../session-manager.js";
import { checkToolScope } from "./utils.js";

const MAX_SESSIONS_JSON = JSON.stringify({
  error: "Service Unavailable: Maximum active sessions reached",
});
const STATELESS_SSE_UNAVAILABLE_JSON = JSON.stringify({
  error: {
    message: "SSE connections not available in stateless mode",
  },
});
const METHOD_NOT_ALLOWED_JSON = JSON.stringify({
  error: { message: "Method not allowed" },
});

/** Optional hooks and limits for streamable/stateless HTTP handling */
export interface StreamableRequestOptions {
  maxBodySize?: number;
  defaultDatabase?: string;
  onSessionClose?: (sessionId: string) => void;
}

function writeJsonRpcError(
  res: ServerResponse,
  status: number,
  code: number,
  message: string,
): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
  );
}

function runWithOptionalAuth<T>(
  authContext: AuthenticatedContext | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  if (authContext !== undefined) {
    return runWithAuthContext(authContext, fn);
  }
  return fn();
}

async function parseJsonBodyOrRespond(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize?: number,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    const body = await readBody(req, maxBodySize);
    return { ok: true, body };
  } catch (err: unknown) {
    if (err instanceof PayloadTooLargeError) {
      metrics.recordHttpError(413);
      writeJsonRpcError(res, 413, -32000, "Payload Too Large");
      return { ok: false };
    }
    metrics.recordHttpError(400);
    writeJsonRpcError(res, 400, -32700, "Parse error: Invalid JSON");
    return { ok: false };
  }
}

function getSessionOwnerKey(authContext?: AuthenticatedContext): string | undefined {
  if (!authContext?.authenticated || authContext.claims === undefined) {
    return undefined;
  }
  const sub = typeof authContext.claims.sub === "string" ? authContext.claims.sub.trim() : "";
  const clientId =
    typeof authContext.claims.client_id === "string"
      ? authContext.claims.client_id.trim()
      : "";
  if (sub === "" && clientId === "") return undefined;
  return `${String(sub.length)}:${sub}:${clientId}`;
}

function isSessionOwnerAuthorized(
  session: NonNullable<ReturnType<SessionManager["get"]>>,
  authContext?: AuthenticatedContext,
): boolean {
  if (session.ownerKey === undefined) return true;
  return getSessionOwnerKey(authContext) === session.ownerKey;
}

function closeAuthorizedSession(
  res: ServerResponse,
  sessionManager: SessionManager,
  sessionId: string,
  authContext?: AuthenticatedContext,
  onSessionClose?: (sessionId: string) => void,
): void {
  const existing = sessionManager.get(sessionId);
  if (existing) {
    if (!isSessionOwnerAuthorized(existing, authContext)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Forbidden: Session belongs to a different principal" }, id: null }));
      return;
    }
    void sessionManager.close(sessionId);
    onSessionClose?.(sessionId);
  }
  res.writeHead(204);
  res.end();
}

function handleStreamableDelete(
  res: ServerResponse,
  sessionManager: SessionManager,
  sessionId: string | undefined,
  authContext?: AuthenticatedContext,
  onSessionClose?: (sessionId: string) => void,
): void {
  if (sessionId === undefined || sessionId === "") {
    writeJsonRpcError(
      res,
      400,
      -32000,
      "Bad Request: No valid session ID provided",
    );
    return;
  }
  closeAuthorizedSession(res, sessionManager, sessionId, authContext, onSessionClose);
}

function validatePostSession(
  res: ServerResponse,
  sessionManager: SessionManager,
  sessionId: string,
  authContext?: AuthenticatedContext,
): ReturnType<SessionManager["get"]> | null {
  const session = sessionManager.get(sessionId);
  if (!session) {
    writeJsonRpcError(
      res,
      400,
      -32000,
      "Bad Request: Session not found or invalid session ID",
    );
    return null;
  }
  if (!isSessionOwnerAuthorized(session, authContext)) {
    res.writeHead(403, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Forbidden: Session belongs to a different principal" }, id: null }));
    return null;
  }
  if (!(session.transport instanceof NodeStreamableHTTPServerTransport)) {
    writeJsonRpcError(
      res,
      400,
      -32000,
      "Bad Request: Session exists but uses a different transport protocol",
    );
    return null;
  }
  if (Date.now() - session.createdAt > SESSION_ABSOLUTE_TTL_MS) {
    writeJsonRpcError(
      res,
      401,
      -32000,
      "Unauthorized: Session absolute TTL expired",
    );
    return null;
  }
  return session;
}

async function dispatchToSessionTransport(
  req: IncomingMessage,
  res: ServerResponse,
  sessionManager: SessionManager,
  sessionId: string,
  authContext?: AuthenticatedContext,
  body?: unknown,
  prevalidatedSession?: ReturnType<SessionManager["get"]>,
): Promise<void> {
  const session = prevalidatedSession ?? validatePostSession(res, sessionManager, sessionId, authContext);
  if (!session || !(session.transport instanceof NodeStreamableHTTPServerTransport)) {
    return;
  }
  sessionManager.incrementInFlight(sessionId);
  try {
    await runWithOptionalAuth(authContext, () =>
      body !== undefined
        ? session.transport.handleRequest(req, res, body)
        : session.transport.handleRequest(req, res),
    );
  } finally {
    sessionManager.decrementInFlight(sessionId);
    sessionManager.touch(sessionId);
  }
}

async function handleInitializePost(
  req: IncomingMessage,
  res: ServerResponse,
  sessionManager: SessionManager,
  body: unknown,
  authContext?: AuthenticatedContext,
  onConnect?: (transport: Transport) => void | Promise<void>,
  onSessionClose?: (sessionId: string) => void,
): Promise<void> {
  if (sessionManager.isFull()) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(MAX_SESSIONS_JSON);
    return;
  }
  const ownerKey = getSessionOwnerKey(authContext);
  if (sessionManager.isPrincipalFull(ownerKey)) {
    writeJsonRpcError(res, 429, -32000, "Too Many Requests: Maximum active sessions per principal reached");
    return;
  }

  const generatedSessionId = randomUUID();
  const newTransport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => generatedSessionId,
  });
  // [INVARIANT]: Register + incrementInFlight before onConnect/handleRequest to prevent sweep races; failed handshakes must evict the slot.
  sessionManager.register(generatedSessionId, newTransport, ownerKey);

  newTransport.onclose = () => {
    const sid = newTransport.sessionId ?? generatedSessionId;
    if (sid && sessionManager.get(sid)) {
      void sessionManager.close(sid);
    }
    if (sid) {
      onSessionClose?.(sid);
    }
  };

  let sessionFailed = false;
  sessionManager.incrementInFlight(generatedSessionId);
  try {
    if (onConnect) {
      await onConnect(newTransport);
    }

    await runWithOptionalAuth(authContext, () =>
      newTransport.handleRequest(req, res, body),
    );

    const failedStatus = res.statusCode >= 400;
    const failedInit = res.headersSent && !newTransport.sessionId;
    if (failedStatus || failedInit) {
      sessionFailed = true;
      await sessionManager.close(generatedSessionId);
      return;
    }

    if (!res.headersSent) {
      res.setHeader("Mcp-Session-Id", generatedSessionId);
    }
  } catch (error) {
    sessionFailed = true;
    await sessionManager.close(generatedSessionId);
    throw error;
  } finally {
    sessionManager.decrementInFlight(generatedSessionId);
    if (!sessionFailed) {
      sessionManager.touch(generatedSessionId);
    }
  }
}

async function handleStreamablePost(
  req: IncomingMessage,
  res: ServerResponse,
  sessionManager: SessionManager,
  sessionId: string | undefined,
  authContext: AuthenticatedContext | undefined,
  onConnect: ((transport: Transport) => void | Promise<void>) | undefined,
  options: StreamableRequestOptions | undefined,
): Promise<void> {
  const hasSessionId = sessionId !== undefined && sessionId !== "";
  // [BOUNDARY]: Validate session principal + TTL before body buffering (parseJsonBodyOrRespond), and enforce checkToolScope before dispatch/initialize.
  const prevalidatedSession = hasSessionId
    ? validatePostSession(res, sessionManager, sessionId, authContext)
    : undefined;
  if (hasSessionId && prevalidatedSession === null) {
    return;
  }

  const parsed = await parseJsonBodyOrRespond(req, res, options?.maxBodySize);
  if (!parsed.ok) return;
  const body = parsed.body;

  if (
    authContext !== undefined &&
    !checkToolScope(body, authContext, res, options?.defaultDatabase)
  ) {
    return;
  }

  if (hasSessionId) {
    await dispatchToSessionTransport(
      req,
      res,
      sessionManager,
      sessionId,
      authContext,
      body,
      prevalidatedSession ?? undefined,
    );
    return;
  }

  if (!sessionId && isInitializeRequest(body)) {
    await handleInitializePost(
      req, res, sessionManager, body, authContext, onConnect, options?.onSessionClose,
    );
    return;
  }

  writeJsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
}

/**
 * Handle streamable HTTP requests (Protocol 2025-03-26)
 */
export async function handleStreamableRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionManager: SessionManager,
  authContext?: AuthenticatedContext,
  onConnect?: (transport: Transport) => void | Promise<void>,
  options?: StreamableRequestOptions,
): Promise<void> {
  const rawSessionId: unknown = req.headers["mcp-session-id"];
  const sessionId = typeof rawSessionId === "string" ? rawSessionId : undefined;

  if (req.method === "DELETE") {
    handleStreamableDelete(res, sessionManager, sessionId, authContext, options?.onSessionClose);
    return;
  }

  if (req.method === "POST") {
    await handleStreamablePost(req, res, sessionManager, sessionId, authContext, onConnect, options);
    return;
  }

  if (sessionId !== undefined && sessionId !== "") {
    await dispatchToSessionTransport(req, res, sessionManager, sessionId, authContext);
    return;
  }

  writeJsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
}

/**
 * Handle stateless HTTP requests on `/mcp`.
 */
export async function handleStatelessRequest(
  req: IncomingMessage,
  res: ServerResponse,
  authContext?: AuthenticatedContext,
  onConnect?: (transport: Transport) => void | Promise<void>,
  options?: StreamableRequestOptions,
): Promise<void> {
  if (req.method === "GET") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(STATELESS_SSE_UNAVAILABLE_JSON);
    return;
  }

  if (req.method === "DELETE") {
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(METHOD_NOT_ALLOWED_JSON);
    return;
  }

  const parsed = await parseJsonBodyOrRespond(req, res, options?.maxBodySize);
  if (!parsed.ok) {
    return;
  }
  const body = parsed.body;

  if (
    authContext !== undefined &&
    !checkToolScope(body, authContext, res, options?.defaultDatabase)
  ) {
    return;
  }

  const transport = new NodeStreamableHTTPServerTransport({});

  if (onConnect) {
    await onConnect(transport);
  }

  try {
    await runWithOptionalAuth(authContext, () =>
      transport.handleRequest(req, res, body),
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error("Stateless transport error", {
      module: "TRANSPORT",
      operation: "stateless-request",
      error: message,
    });
    if (!res.headersSent) {
      writeJsonRpcError(res, 500, -32603, "Internal server error");
    }
  } finally {
    await transport.close();
  }
}
