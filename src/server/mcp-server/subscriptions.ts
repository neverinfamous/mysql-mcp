import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpServer as SdkMcpServer } from "@modelcontextprotocol/server";
import type { SubscriptionManager } from "../subscription-manager.js";

const VALID_TABLE_URI_RE =
  /^mysql:\/\/table\/(?:[a-zA-Z0-9_$]+\.)?[a-zA-Z0-9_$]+$/;

function extractSessionId(ctx: {
  sessionId?: string;
  http?: { req?: { headers?: unknown } };
}): string {
  if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
    return ctx.sessionId;
  }
  const headers = ctx.http?.req?.headers;
  if (
    typeof headers === "object" &&
    headers !== null &&
    "get" in headers &&
    typeof headers.get === "function"
  ) {
    const val = (headers as { get: (k: string) => string | null }).get(
      "mcp-session-id",
    );
    if (val !== null && val !== "") {
      return val;
    }
  } else if (typeof headers === "object" && headers !== null) {
    const val = (headers as Record<string, string | undefined>)[
      "mcp-session-id"
    ];
    if (val !== undefined && val !== "") {
      return val;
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
): void {
  server.server.setRequestHandler("resources/subscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);

    if (!isSubscribableUri(uri)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Resource ${uri} is not subscribable`,
      );
    }

    subscriptionManager.registerSessionServer(sessionId, server);
    subscriptionManager.subscribe(uri, sessionId);
    return {};
  });

  server.server.setRequestHandler("resources/unsubscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);
    subscriptionManager.unsubscribe(uri, sessionId);
    return {};
  });
}
