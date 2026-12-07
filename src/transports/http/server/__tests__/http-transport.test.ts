import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HttpTransport } from "../http-transport.js";
import { authenticateRequest } from "../request-pipeline.js";
import { OAuthResourceServer } from "../../../../auth/oauth-resource-server.js";
import * as http from "node:http";
import { handleStreamableRequest } from "../streamable.js";

vi.mock("../streamable.js", () => ({
  handleStreamableRequest: vi.fn(),
  handleStatelessRequest: vi.fn(),
}));

vi.mock("node:http", () => {
  const mockServer = {
    listen: vi.fn((port, host, cb) => cb?.()),
    close: vi.fn((cb) => cb?.()),
    on: vi.fn(),
    setTimeout: vi.fn(),
    keepAliveTimeout: 0,
    headersTimeout: 0,
  };
  return {
    createServer: vi.fn(() => mockServer),
    IncomingMessage: vi.fn(),
    ServerResponse: vi.fn(),
  };
});

vi.mock("redis", () => ({
  createClient: vi.fn(() => ({
    connect: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn(),
    quit: vi.fn().mockResolvedValue(undefined),
    isOpen: true,
    on: vi.fn(),
  })),
}));

describe("HttpTransport", () => {
  let transport: HttpTransport;
  let savedRedisUrl: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    savedRedisUrl = process.env["REDIS_URL"];
    delete process.env["REDIS_URL"];
    transport = new HttpTransport({ port: 8080 });
  });

  afterEach(async () => {
    await transport.stop();
    if (savedRedisUrl === undefined) {
      delete process.env["REDIS_URL"];
    } else {
      process.env["REDIS_URL"] = savedRedisUrl;
    }
  });

  describe("lifecycle", () => {
    it("should start the server", async () => {
      await transport.start();
      expect(http.createServer).toHaveBeenCalled();
      const server = (http.createServer as Record<string, unknown>).mock.results[0].value;
      expect(server.listen).toHaveBeenCalledWith(8080, "localhost", expect.any(Function));
    });

    it("should initialize redis client if REDIS_URL is provided", async () => {
      const origUrl = process.env["REDIS_URL"];
      process.env["REDIS_URL"] = "redis://localhost";
      
      const t = new HttpTransport({ port: 8080 });
      await t.start();
      
      const { createClient } = await import("redis");
      expect(createClient).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "redis://localhost",
          disableOfflineQueue: true,
        }),
      );
      
      if (origUrl === undefined) delete process.env["REDIS_URL"];
      else process.env["REDIS_URL"] = origUrl;
      
      await t.stop();
    });

    it("should resolve start() without blocking when REDIS_URL connect is unreachable", async () => {
      const origUrl = process.env["REDIS_URL"];
      process.env["REDIS_URL"] = "redis://127.0.0.1:6399";
      const { createClient } = await import("redis");
      const mockCreateClient = vi.mocked(createClient);
      const prevImpl = mockCreateClient.getMockImplementation();
      mockCreateClient.mockImplementation((() => ({
        connect: vi.fn(() => new Promise<void>(() => {})),
        destroy: vi.fn(),
        quit: vi.fn().mockResolvedValue(undefined),
        isOpen: false,
        on: vi.fn(),
      })) as never);

      const t = new HttpTransport({ port: 8081 });
      try {
        await expect(t.start()).resolves.toBeUndefined();
      } finally {
        if (origUrl === undefined) delete process.env["REDIS_URL"];
        else process.env["REDIS_URL"] = origUrl;
        if (prevImpl) mockCreateClient.mockImplementation(prevImpl);
        await t.stop();
      }
    });

    it("should stop the server gracefully", async () => {
      await transport.start();
      const server = (http.createServer as Record<string, unknown>).mock.results[0].value;
      await transport.stop();
      expect(server.close).toHaveBeenCalled();
    });
  });

  describe("request handling", () => {
    let req: any;
    let res: any;

    beforeEach(() => {
      req = {
        method: "GET",
        url: "/",
        headers: { host: "localhost" },
        socket: { remoteAddress: "127.0.0.1" },
        on: vi.fn(),
      };
      res = {
        writeHead: vi.fn(),
        end: vi.fn(),
        _endSpy: vi.fn(),
        setHeader: vi.fn(),
        on: vi.fn(),
        write: vi.fn(),
      };
      res._endSpy = vi.fn();
      res.end = res._endSpy;
    });

    it("should handle request routing", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/health";
      await requestHandler(req, res);
      
      expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
      expect((res as any)._endSpy).toHaveBeenCalledWith(expect.stringContaining("status"));
    });

    it("should handle preflight OPTIONS requests", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.method = "OPTIONS";
      await requestHandler(req, res);
      
      expect(res.writeHead).toHaveBeenCalledWith(204);
      expect((res as any)._endSpy).toHaveBeenCalled();
    });

    it("should handle /.well-known/oauth-protected-resource", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/.well-known/oauth-protected-resource";
      await requestHandler(req, res);
      
      expect(res.writeHead).toHaveBeenCalledWith(404);
    });

    it("should handle /metrics", async () => {
      const metricsTransport = new HttpTransport({ port: 8080, metricsExport: "prometheus" });
      await metricsTransport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/metrics";
      requestHandler(req, res);
      
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
      });
      expect((res as any)._endSpy).toHaveBeenCalledWith(expect.stringContaining(""));
      await metricsTransport.stop();
    });

    it("should handle / (root info)", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/";
      req.method = "GET";
      requestHandler(req, res);
      
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(200, expect.any(Object));
      });
    });

    it("should handle /mcp", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/mcp";
      req.method = "POST";
      requestHandler(req, res);
      
      await vi.waitFor(() => {
        expect(handleStreamableRequest).toHaveBeenCalled();
      });
    });

    it("should handle 404 for unknown paths", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/unknown-path";
      req.method = "GET";
      requestHandler(req, res);
      
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(404);
      });
      expect((res as any)._endSpy).toHaveBeenCalledWith(expect.stringContaining("Not found"));
    });

    it("should handle payload too large", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
      
      req.url = "/mcp";
      req.headers["content-length"] = "10000000"; // Exceeds default limit
      requestHandler(req, res);
      
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(413, expect.any(Object));
      });
    });

    describe("Simple Bearer Token auth", () => {
      let authTransport: HttpTransport;
      beforeEach(() => {
        authTransport = new HttpTransport({ port: 8080, authToken: "secret-token" });
      });

      afterEach(async () => {
        await authTransport.stop();
      });

      it("should reject if no token is provided", async () => {
        await authTransport.start();
        const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
        
        req.url = "/mcp";
        requestHandler(req, res);
        
        await vi.waitFor(() => {
          expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
        });
        expect((res as any)._endSpy).toHaveBeenCalledWith(expect.stringContaining("Bearer token required"));
      });

      it("should reject if token is invalid", async () => {
        await authTransport.start();
        const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
        
        req.url = "/mcp";
        req.headers.authorization = "Bearer wrong-token";
        requestHandler(req, res);
        
        await vi.waitFor(() => {
          expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
        });
        expect((res as any)._endSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid bearer token"));
      });

      it("should accept valid token", async () => {
        await authTransport.start();
        const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];
        
        req.url = "/mcp";
        req.headers.authorization = "Bearer secret-token";
        requestHandler(req, res);
        
        // After auth, it continues to handleStreamableRequest since we mocked it
        await vi.waitFor(() => {
          expect(handleStreamableRequest).toHaveBeenCalled();
        });
      });

      it("should allow GET / without token when auth is enabled", async () => {
        await authTransport.start();
        const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];

        req.url = "/";
        req.method = "GET";
        requestHandler(req, res);

        await vi.waitFor(() => {
          expect(res.writeHead).toHaveBeenCalledWith(200, {
            "Content-Type": "application/json",
          });
        });
      });

      it("should still require token for GET /metrics when auth is enabled", async () => {
        const metricsAuthTransport = new HttpTransport({
          port: 8080,
          authToken: "secret-token",
          metricsExport: "prometheus",
        });
        await metricsAuthTransport.start();
        try {
          const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];

          req.url = "/metrics";
          req.method = "GET";
          requestHandler(req, res);

          await vi.waitFor(() => {
            expect(res.writeHead).toHaveBeenCalledWith(401, expect.any(Object));
          });
        } finally {
          await metricsAuthTransport.stop();
        }
      });
    });

    it("should return 404 for removed legacy /sse and /messages endpoints", async () => {
      await transport.start();
      const requestHandler = (http.createServer as Record<string, unknown>).mock.calls[0][0];

      req.url = "/sse";
      req.method = "GET";
      requestHandler(req, res);
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(404);
      });

      (res.writeHead as ReturnType<typeof vi.fn>).mockClear();
      req.url = "/messages";
      req.method = "POST";
      requestHandler(req, res);
      await vi.waitFor(() => {
        expect(res.writeHead).toHaveBeenCalledWith(404);
      });
    });

    it("should fail closed with 500 in authenticateRequest when resourceServer lacks tokenValidator", async () => {
      const resourceServer = new OAuthResourceServer({
        resource: "https://mcp.example.com",
        authorizationServers: ["https://auth.example.com"],
        scopesSupported: ["read"],
      });
      const result = await authenticateRequest(req, res, "/mcp", {
        port: 8080,
        resourceServer,
      });
      expect(result).toEqual({ ok: false });
      expect(res.writeHead).toHaveBeenCalledWith(500, {
        "Content-Type": "application/json",
      });
    });

  });

  describe("getTransports", () => {
    it("should return transports from session manager", () => {
      const transports = transport.getTransports();
      expect(transports).toBeDefined();
    });
  });

  describe("fail-closed resourceServer guard", () => {
    it("should reject construction when resourceServer lacks tokenValidator", () => {
      const resourceServer = new OAuthResourceServer({
        resource: "https://mcp.example.com",
        authorizationServers: ["https://auth.example.com"],
        scopesSupported: ["read"],
      });
      expect(
        () => new HttpTransport({ port: 8080, resourceServer }),
      ).toThrow(/tokenValidator/);
    });
  });
});
