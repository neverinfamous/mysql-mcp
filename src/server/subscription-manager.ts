import { ProtocolError, ProtocolErrorCode, type McpServer } from "@modelcontextprotocol/server";
import { logger } from "../utils/logger.js";

export const MAX_SUBSCRIPTIONS_PER_SESSION = 64;
export const MAX_TOTAL_SUBSCRIPTIONS = 4096;

/**
 * Manages MCP resource subscriptions for the server.
 * Tracks which transport sessions are subscribed to which resource URIs.
 */
export class SubscriptionManager {
  private readonly server: McpServer;

  // Map of URI string -> Set of Session IDs
  private subscriptions = new Map<string, Set<string>>();

  // Reverse index: Session ID -> Set of URIs (for O(k) disconnect cleanup)
  private sessionToUris = new Map<string, Set<string>>();
  private totalSubscriptions = 0;

  // Map of Session ID -> connected SDK McpServer instance (for multi-session HTTP)
  private sessionServers = new Map<string, McpServer>();

  // Reverse index: SDK McpServer instance -> Set of Session IDs (for O(k) unregisterServer)
  private serverToSessions = new Map<McpServer, Set<string>>();

  constructor(server: McpServer) {
    this.server = server;
  }

  /**
   * Register the connected SDK McpServer instance for a session ID.
   */
  public registerSessionServer(
    sessionId: string,
    sessionServer: McpServer,
  ): void {
    if (!sessionId) {
      return;
    }
    const prev = this.sessionServers.get(sessionId);
    if (prev !== undefined && prev !== sessionServer) {
      this.serverToSessions.get(prev)?.delete(sessionId);
    }
    this.sessionServers.set(sessionId, sessionServer);
    let sessions = this.serverToSessions.get(sessionServer);
    if (!sessions) {
      sessions = new Set<string>();
      this.serverToSessions.set(sessionServer, sessions);
    }
    sessions.add(sessionId);
  }

  /**
   * Remove the SDK McpServer registration for a session ID.
   */
  public unregisterSessionServer(sessionId: string): void {
    if (!sessionId) {
      return;
    }
    const server = this.sessionServers.get(sessionId);
    if (server !== undefined) {
      const sessions = this.serverToSessions.get(server);
      if (sessions) {
        sessions.delete(sessionId);
        if (sessions.size === 0) {
          this.serverToSessions.delete(server);
        }
      }
      this.sessionServers.delete(sessionId);
    }
  }

  /**
   * Unregister all sessions bound to a closed SDK McpServer instance.
   */
  public unregisterServer(sessionServer: McpServer): void {
    const sessions = this.serverToSessions.get(sessionServer);
    if (!sessions) return;
    for (const sessionId of [...sessions]) {
      this.unsubscribeSession(sessionId);
    }
    this.serverToSessions.delete(sessionServer);
  }

  /**
   * Subscribe a session to a resource URI.
   */
  public subscribe(uri: string, sessionId?: string): void {
    if (!sessionId) {
      logger.debug(
        `Subscription requested for ${uri} but no sessionId provided. Assuming stateless transport.`,
      );
      return;
    }

    const existingSessions = this.subscriptions.get(uri);
    if (existingSessions?.has(sessionId)) {
      return;
    }

    const sessionUris = this.sessionToUris.get(sessionId);
    if (sessionUris && sessionUris.size >= MAX_SUBSCRIPTIONS_PER_SESSION) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Maximum subscriptions per session reached (${String(MAX_SUBSCRIPTIONS_PER_SESSION)})`,
      );
    }
    if (this.totalSubscriptions >= MAX_TOTAL_SUBSCRIPTIONS) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Maximum total subscriptions reached (${String(MAX_TOTAL_SUBSCRIPTIONS)})`,
      );
    }

    let sessions = existingSessions;
    if (!sessions) {
      sessions = new Set<string>();
      this.subscriptions.set(uri, sessions);
    }

    sessions.add(sessionId);
    let uris = sessionUris;
    if (!uris) {
      uris = new Set<string>();
      this.sessionToUris.set(sessionId, uris);
    }
    uris.add(uri);
    this.totalSubscriptions++;
    logger.debug(`Session ${sessionId} subscribed to resource ${uri}`);
  }

  /**
   * Unsubscribe a session from a resource URI.
   */
  public unsubscribe(uri: string, sessionId?: string): void {
    if (!sessionId) {
      return;
    }

    const sessions = this.subscriptions.get(uri);
    if (sessions?.has(sessionId)) {
      sessions.delete(sessionId);
      if (this.totalSubscriptions > 0) this.totalSubscriptions--;
      const uris = this.sessionToUris.get(sessionId);
      if (uris) {
        uris.delete(uri);
        if (uris.size === 0) {
          this.sessionToUris.delete(sessionId);
        }
      }
      logger.debug(`Session ${sessionId} unsubscribed from resource ${uri}`);

      if (sessions.size === 0) {
        this.subscriptions.delete(uri);
      }
    }
  }

  /**
   * Unsubscribe a session from all resources (useful on transport disconnect).
   */
  public unsubscribeSession(sessionId: string): void {
    this.unregisterSessionServer(sessionId);
    const uris = this.sessionToUris.get(sessionId);
    if (!uris) return;
    let count = 0;
    for (const uri of uris) {
      const sessions = this.subscriptions.get(uri);
      if (sessions?.delete(sessionId)) {
        count++;
        if (this.totalSubscriptions > 0) this.totalSubscriptions--;
        if (sessions.size === 0) {
          this.subscriptions.delete(uri);
        }
      }
    }
    this.sessionToUris.delete(sessionId);
    if (count > 0) {
      logger.debug(
        `Session ${sessionId} disconnected, removed ${count} subscriptions`,
      );
    }
  }

  /**
   * Notifies all subscribed clients that a resource has changed.
   */
  public async notifyResourceUpdated(uri: string): Promise<void> {
    const sessions = this.subscriptions.get(uri);
    if (!sessions || sessions.size === 0) {
      return;
    }

    const targetServers = new Set<McpServer>();
    for (const sessionId of sessions) {
      targetServers.add(this.sessionServers.get(sessionId) ?? this.server);
    }

    await Promise.allSettled(
      Array.from(targetServers).map(async (targetServer) => {
        try {
          await targetServer.server.sendResourceUpdated({ uri });
          logger.debug(`Notified subscribers of update to ${uri}`);
        } catch (error) {
          logger.error(`Failed to notify subscribers for ${uri}`, {
            error: String(error),
          });
        }
      }),
    );
  }

  /**
   * Notifies subscribers of schema-related resources (schema, tables, and specific tables).
   */
  public async notifySchemaSubscribers(): Promise<void> {
    if (this.subscriptions.size === 0) return;

    const urisToNotify = new Set<string>([
      "mysql://schema",
      "mysql://tables",
    ]);

    // Find any specific table subscriptions
    for (const uri of this.subscriptions.keys()) {
      if (uri.startsWith("mysql://table/")) {
        urisToNotify.add(uri);
      }
    }

    const promises = Array.from(urisToNotify).map((uri) =>
      this.notifyResourceUpdated(uri),
    );
    await Promise.allSettled(promises);
  }

  /**
   * Check if there are any active subscribers for a specific URI.
   */
  public hasSubscribers(uri: string): boolean {
    const sessions = this.subscriptions.get(uri);
    return sessions ? sessions.size > 0 : false;
  }
}
