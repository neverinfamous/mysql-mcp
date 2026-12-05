/**
 * mysql-mcp - Authorization Server Discovery
 *
 * RFC 8414 Authorization Server Metadata discovery.
 */

import type {
  AuthServerDiscoveryConfig,
  AuthorizationServerMetadata,
} from "./types.js";
import { AuthServerDiscoveryError } from "./errors.js";
import { logger } from "../utils/logger.js";
import {
  isLoopbackHost,
  pinnedFetch,
  readBoundedJson,
  validateOutboundUrl,
} from "./outbound-fetch.js";
import { z } from "zod";

const MetadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string().optional(),
  token_endpoint: z.string(),
  jwks_uri: z.string().optional(),
  registration_endpoint: z.string().optional(),
  scopes_supported: z.array(z.string()).optional(),
  response_types_supported: z.array(z.string()).optional(),
  grant_types_supported: z.array(z.string()).optional(),
  token_endpoint_auth_methods_supported: z.array(z.string()).optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
}).loose();

/**
 * Authorization Server Discovery (RFC 8414)
 */
export class AuthorizationServerDiscovery {
  private readonly config: AuthServerDiscoveryConfig;
  private metadataCache: AuthorizationServerMetadata | null = null;
  private cacheTime = 0;
  private pendingDiscovery: Promise<AuthorizationServerMetadata> | null = null;

  constructor(config: AuthServerDiscoveryConfig) {
    this.config = {
      ...config,
      cacheTtl: config.cacheTtl ?? 3600,
      timeout: config.timeout ?? 5000,
    };
  }

  /**
   * Discover authorization server metadata
   */
  async discover(): Promise<AuthorizationServerMetadata> {
    const now = Date.now();
    const cacheTtlMs = (this.config.cacheTtl ?? 3600) * 1000;

    // Check cache
    if (this.metadataCache && now - this.cacheTime < cacheTtlMs) {
      return this.metadataCache;
    }

    if (this.pendingDiscovery !== null) {
      return this.pendingDiscovery;
    }

    this.pendingDiscovery = this.fetchAndValidateMetadata(now).finally(() => {
      this.pendingDiscovery = null;
    });
    return this.pendingDiscovery;
  }

  private async fetchAndValidateMetadata(
    startedAt: number,
  ): Promise<AuthorizationServerMetadata> {
    try {
      // RFC 8414 §3: insert well-known suffix before any issuer path component
      const parsedIssuer = new URL(this.config.authServerUrl);
      const allowLoopback = isLoopbackHost(parsedIssuer.hostname);
      const issuerPath = parsedIssuer.pathname.replace(/\/+$/, "");
      const wellKnownUrl = await validateOutboundUrl(
        new URL(
          `/.well-known/oauth-authorization-server${issuerPath}`,
          parsedIssuer.origin,
        ).toString(),
        { allowLoopback },
      );

      const controller = new AbortController();
      const timeoutId = setTimeout(
        () => controller.abort(),
        this.config.timeout,
      );

      let response: Response;
      try {
        response = await pinnedFetch(
          wellKnownUrl.toString(),
          {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          },
          { allowLoopback },
        );
      } finally {
        clearTimeout(timeoutId);
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const rawData = await readBoundedJson(response);
      const metadata: AuthorizationServerMetadata = MetadataSchema.parse(rawData);

      // Validate remote-supplied endpoints against SSRF / scheme downgrade
      if (metadata.jwks_uri) {
        await validateOutboundUrl(metadata.jwks_uri, { allowLoopback });
      }
      await validateOutboundUrl(metadata.token_endpoint, { allowLoopback });
      if (metadata.authorization_endpoint) {
        await validateOutboundUrl(metadata.authorization_endpoint, { allowLoopback });
      }
      if (metadata.registration_endpoint) {
        await validateOutboundUrl(metadata.registration_endpoint, { allowLoopback });
      }

      // RFC 8414 §3.3: metadata.issuer MUST match the queried issuer identifier
      const normalizedExpectedIssuer = this.config.authServerUrl.replace(/\/+$/, "");
      const normalizedActualIssuer = metadata.issuer.replace(/\/+$/, "");
      if (normalizedActualIssuer !== normalizedExpectedIssuer) {
        throw new Error(
          `Issuer mismatch: expected ${normalizedExpectedIssuer}, got ${normalizedActualIssuer}`,
        );
      }

      // Cache the metadata
      this.metadataCache = metadata;
      this.cacheTime = startedAt;

      logger.debug("Auth server metadata discovered", {
        issuer: metadata.issuer,
      });

      return metadata;
    } catch (error) {
      logger.error("Auth server discovery failed", {
        url: this.config.authServerUrl,
        error: String(error),
      });
      throw new AuthServerDiscoveryError(
        `Failed to discover auth server at ${this.config.authServerUrl}: ${String(error)}`,
      );
    }
  }

  /**
   * Get JWKS URI from discovered metadata
   */
  async getJwksUri(): Promise<string> {
    const metadata = await this.discover();
    if (!metadata.jwks_uri) {
      throw new AuthServerDiscoveryError(
        "Auth server metadata does not include jwks_uri",
      );
    }
    return metadata.jwks_uri;
  }

  /**
   * Get token endpoint from discovered metadata
   */
  async getTokenEndpoint(): Promise<string> {
    const metadata = await this.discover();
    return metadata.token_endpoint;
  }

  /**
   * Get registration endpoint (if available)
   */
  async getRegistrationEndpoint(): Promise<string | undefined> {
    const metadata = await this.discover();
    return metadata.registration_endpoint;
  }

  /**
   * Check if auth server supports a specific grant type
   */
  async supportsGrantType(grantType: string): Promise<boolean> {
    const metadata = await this.discover();
    return metadata.grant_types_supported?.includes(grantType) ?? false;
  }

  /**
   * Invalidate cache
   */
  invalidateCache(): void {
    this.metadataCache = null;
    this.cacheTime = 0;
  }
}

/**
 * Create an authorization server discovery instance
 */
export function createAuthServerDiscovery(
  config: AuthServerDiscoveryConfig,
): AuthorizationServerDiscovery {
  return new AuthorizationServerDiscovery(config);
}
