import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import type { SubscriptionManager } from "../subscription-manager.js";
import { isRecord } from "../../utils/type-guards.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeResourceScope } from "../../auth/scope-enforcement.js";

const VALID_TABLE_URI_RE =
  /^mysql:\/\/table\/(?:[a-zA-Z0-9_$]{1,64}\.)?[a-zA-Z0-9_$]{1,64}$/;

function extractSessionId(ctx: {
  sessionId?: string;
  http?: { req?: { headers?: unknown } };
}): string {
  if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
    return ctx.sessionId;
  }
  const headers = ctx.http?.req?.headers;
  if (isRecord(headers)) {
    const getter = headers["get"];
    if (typeof getter === "function") {
      const val: unknown = Reflect.apply(getter, headers, ["mcp-session-id"]);
      if (typeof val === "string" && val !== "") {
        return val;
      }
    } else {
      const val = headers["mcp-session-id"];
      if (typeof val === "string" && val !== "") {
        return val;
      }
    }
  }
  return "default";
}

function isSubscribableUri(uri: string): boolean {
  if (
    uri === "mysql://schema" ||
    uri === "mysql://tables" ||
    uri === "mysql://health"
  ) {
    return true;
  }
  return VALID_TABLE_URI_RE.test(uri);
}

export function setupSubscriptions(
  server: SdkMcpServer,
  subscriptionManager: SubscriptionManager,
  getDefaultDatabase?: () => string | undefined,
): void {
  server.server.setRequestHandler("resources/subscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);

    if (!isSubscribableUri(uri)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Resource ${sanitizeLogText(uri)} is not subscribable`,
      );
    }

    const authCtx = getAuthContext();
    if (authCtx !== undefined) {
      const authResult = authorizeResourceScope(
        authCtx.scopes,
        uri,
        getDefaultDatabase?.(),
      );
      if (!authResult.allowed) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden: ${authResult.reason ?? "Insufficient scope for resource subscription"}`,
        );
      }
    }

    subscriptionManager.registerSessionServer(sessionId, server);
    subscriptionManager.subscribe(uri, sessionId);
    return {};
  });

  server.server.setRequestHandler("resources/unsubscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);

    const authCtx = getAuthContext();
    if (authCtx !== undefined) {
      const authResult = authorizeResourceScope(
        authCtx.scopes,
        uri,
        getDefaultDatabase?.(),
      );
      if (!authResult.allowed) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden: ${authResult.reason ?? "Insufficient scope for resource unsubscription"}`,
        );
      }
    }

    subscriptionManager.unsubscribe(uri, sessionId);
    return {};
  });
}
