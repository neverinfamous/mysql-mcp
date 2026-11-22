import type { McpServer } from "@modelcontextprotocol/server";
import { logger } from "../utils/logger.js";

/**
 * Manages MCP resource subscriptions for the server.
 * Tracks which transport sessions are subscribed to which resource URIs.
 */
export class SubscriptionManager {
  private readonly server: McpServer;

  // Map of URI string -> Set of Session IDs
  private subscriptions = new Map<string, Set<string>>();

  // Map of Session ID -> connected SDK McpServer instance (for multi-session HTTP)
  private sessionServers = new Map<string, McpServer>();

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
    this.sessionServers.set(sessionId, sessionServer);
  }

  /**
   * Remove the SDK McpServer registration for a session ID.
   */
  public unregisterSessionServer(sessionId: string): void {
    if (!sessionId) {
      return;
    }
    this.sessionServers.delete(sessionId);
  }

  /**
   * Unregister all sessions bound to a closed SDK McpServer instance.
   */
  public unregisterServer(sessionServer: McpServer): void {
    const matchedSessionIds: string[] = [];
    for (const [sessionId, server] of this.sessionServers.entries()) {
      if (server === sessionServer) {
        matchedSessionIds.push(sessionId);
      }
    }
    for (const sessionId of matchedSessionIds) {
      this.unsubscribeSession(sessionId);
    }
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

    let sessions = this.subscriptions.get(uri);
    if (!sessions) {
      sessions = new Set<string>();
      this.subscriptions.set(uri, sessions);
    }

    if (!sessions.has(sessionId)) {
      sessions.add(sessionId);
      logger.debug(`Session ${sessionId} subscribed to resource ${uri}`);
    }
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
    this.sessionServers.delete(sessionId);
    let count = 0;
    for (const [uri, sessions] of this.subscriptions.entries()) {
      if (sessions.has(sessionId)) {
        sessions.delete(sessionId);
        count++;
        if (sessions.size === 0) {
          this.subscriptions.delete(uri);
        }
      }
    }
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
