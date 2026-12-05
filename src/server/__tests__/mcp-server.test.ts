/**
 * mysql-mcp - McpServer Unit Tests
 *
 * Tests for MCP server lifecycle, adapter registration,
 * tool filtering integration, and configuration.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  McpServer,
  createServer,
  parseMySQLConnectionString,
  DEFAULT_CONFIG,
} from "../mcp-server/index.js";
import { createMockMySQLAdapter } from "../../__tests__/mocks/index.js";
import { VERSION } from "../../version.js";
import type { TransportType } from "../../types/index.js";

// Mock the StdioServerTransport
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  StdioServerTransport: class MockStdioTransport {},
}));

// Mock HTTP transport
const mockHttpTransport = {
  start: vi.fn(),
  stop: vi.fn(),
};

vi.mock("../../transports/http/index.js", () => ({
  createHttpTransport: vi.fn(() => mockHttpTransport),
}));

// Mock OAuth dependencies
vi.mock("../../auth/oauth-resource-server.js", () => ({
  OAuthResourceServer: class MockOAuthResourceServer {
    constructor(_config: unknown) {}
  },
}));

vi.mock("../../auth/token-validator.js", () => ({
  TokenValidator: class MockTokenValidator {
    constructor(_config: unknown) {}
  },
}));

// Mock SystemDb so lifecycle unit tests do not initialize real on-disk SQLite databases
vi.mock("../../observability/system-db.js", () => ({
  SystemDb: class MockSystemDb {
    init = vi.fn().mockResolvedValue(undefined);
    close = vi.fn();
    isInitialized = vi.fn().mockReturnValue(false);
    getDb = vi.fn().mockReturnValue(null);
  },
}));

// Mock the MCP SDK server with a proper class - capture constructor args
let lastMockMcpServerOptions: unknown = null;
vi.mock("@modelcontextprotocol/server", () => ({
  ProtocolError: class ProtocolError extends Error {
    constructor(public code: number, message?: string) {
      super(message);
    }
  },
  ProtocolErrorCode: { InternalError: -32603, InvalidParams: -32602, InvalidRequest: -32600, MethodNotFound: -32601, ParseError: -32700 },
  McpServer: class MockMcpServer {
    private connected = false;
    connect = vi.fn().mockImplementation(() => {
      this.connected = true;
      return Promise.resolve(undefined);
    });
    close = vi.fn().mockImplementation(() => {
      this.connected = false;
      return Promise.resolve(undefined);
    });
    isConnected = vi.fn().mockImplementation(() => this.connected);
    tool = vi.fn();
    registerTool = vi.fn();
    resource = vi.fn();
    registerResource = vi.fn();
    prompt = vi.fn();
    server = {
      setRequestHandler: vi.fn(),
      sendResourceUpdated: vi.fn(),
      assertCanSetRequestHandler: vi.fn(),
      registerCapabilities: vi.fn(),
    };
    constructor(_serverInfo: unknown, options: unknown) {
      lastMockMcpServerOptions = options;
    }
  },
  ResourceTemplate: class MockResourceTemplate {
    constructor(public template: string, public options?: any) {}
  }
}));

// Mock logger
vi.mock("../../utils/logger.js", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock MCP logging
vi.mock("../../logging/mcp-logging.js", () => ({
  mcpLogger: {
    setServer: vi.fn(),
    setConnected: vi.fn(),
    info: vi.fn(),
    notice: vi.fn(),
  },
}));

// Mock progress reporter
vi.mock("../../progress/progress-reporter.js", () => ({
  progressFactory: {
    setServer: vi.fn(),
  },
}));

describe("DEFAULT_CONFIG", () => {
  it("should have correct default values", () => {
    expect(DEFAULT_CONFIG.name).toBe("mysql-mcp");
    expect(DEFAULT_CONFIG.version).toBe(VERSION);
    expect(DEFAULT_CONFIG.transport).toBe("stdio");
    expect(DEFAULT_CONFIG.databases).toEqual([]);
  });
});

describe("McpServer", () => {
  let server: McpServer;

  beforeEach(() => {
    vi.clearAllMocks();
    server = new McpServer();
  });

  describe("constructor", () => {
    it("should create server with default config", () => {
      const config = server.getConfig();
      expect(config.name).toBe("mysql-mcp");
      expect(config.version).toBe(VERSION);
      expect(config.transport).toBe("stdio");
    });

    it("should merge custom config with defaults", () => {
      const customServer = new McpServer({
        name: "custom-server",
        transport: "http",
        allowedIoRoots: ["/tmp"],
      });
      const config = customServer.getConfig();
      expect(config.name).toBe("custom-server");
      expect(config.transport).toBe("http");
      expect(config.version).toBe(VERSION); // Default preserved
    });

    it("should parse tool filter from config", () => {
      const filteredServer = new McpServer({
        toolFilter: "-base,+starter",
      });
      const filter = filteredServer.getToolFilter();
      expect(filter.rules.length).toBeGreaterThan(0);
    });

    it("should pass instructions to SDK server", () => {
      new McpServer();
      expect(lastMockMcpServerOptions).toHaveProperty("instructions");
      expect(
        (lastMockMcpServerOptions as { instructions: string }).instructions,
      ).toContain("mysql-mcp");
    });
  });

  describe("registerAdapter", () => {
    it("should register an adapter", () => {
      const mockAdapter = createMockMySQLAdapter();
      server.registerAdapter(
        mockAdapter,
      );
      expect(server.getAdapter("mysql:default")).toBe(mockAdapter);
    });

    it("should register adapter with custom alias", () => {
      const mockAdapter = createMockMySQLAdapter();
      server.registerAdapter(
        mockAdapter,
        "primary-db",
      );
      expect(server.getAdapter("primary-db")).toBe(mockAdapter);
    });

    it("should not register duplicate adapters", () => {
      const mockAdapter = createMockMySQLAdapter();
      server.registerAdapter(
        mockAdapter,
      );
      server.registerAdapter(
        mockAdapter,
      ); // Should warn but not fail
      expect(server.getAdapters().size).toBe(1);
    });
  });

  describe("getAdapter", () => {
    it("should return undefined for non-existent adapter", () => {
      expect(server.getAdapter("non-existent")).toBeUndefined();
    });
  });

  describe("getAdapters", () => {
    it("should return empty map initially", () => {
      expect(server.getAdapters().size).toBe(0);
    });

    it("should return all registered adapters", () => {
      server.registerAdapter(
        createMockMySQLAdapter(),
        "db1",
      );
      server.registerAdapter(
        createMockMySQLAdapter(),
        "db2",
      );
      expect(server.getAdapters().size).toBe(2);
    });
  });

  describe("start", () => {
    it("should start the server with stdio transport by default", async () => {
      await server.start();
      expect(server.isRunning()).toBe(true);
    });

    it("should start with http transport", async () => {
      const httpServer = new McpServer({
        transport: "http",
        port: 8080,
        allowedIoRoots: ["/tmp"],
      });

      await httpServer.start();
      expect(httpServer.isRunning()).toBe(true);

      // Verify http transport was created and started
      const { createHttpTransport } =
        await import("../../transports/http/index.js");
      expect(createHttpTransport).toHaveBeenCalledWith(
        expect.objectContaining({ port: 8080 }),
        expect.any(Function),
      );
      expect(mockHttpTransport.start).toHaveBeenCalled();

      // Test onConnect callback
      const onConnectCall = (createHttpTransport as ReturnType<typeof vi.fn>).mock.calls[0][1];
      const mockMcpTransport = {
        start: vi.fn(),
        close: vi.fn(),
        send: vi.fn()
      } as Record<string, unknown>;
      await onConnectCall(mockMcpTransport);
      
      // onConnect should close existing connection and open new one
      expect(lastMockMcpServerOptions).toBeDefined();
    });

    it("should configure OAuth when enabled", async () => {
      const oauthServer = new McpServer({
        transport: "http",
        allowedIoRoots: ["/tmp"],
        oauth: {
          enabled: true,
          issuer: "https://auth.example.com",
          audience: "test-audience",
          jwksUri: "https://auth.example.com/.well-known/jwks.json",
        },
      });

      await oauthServer.start();

      const { createHttpTransport } =
        await import("../../transports/http/index.js");
      expect(createHttpTransport).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceServer: expect.any(Object),
          tokenValidator: expect.any(Object),
        }),
        expect.any(Function),
      );
    });

    it("should throw if OAuth enabled but missing config", async () => {
      const badConfigServer = new McpServer({
        transport: "http",
        allowedIoRoots: ["/tmp"],
        oauth: {
          enabled: true,
          // Missing issuer/audience
        },
      });

      await expect(badConfigServer.start()).rejects.toThrow();
    });

    it("should fail if transport start fails", async () => {
      mockHttpTransport.start.mockRejectedValueOnce(new Error("Port in use"));

      const httpServer = new McpServer({ transport: "http", allowedIoRoots: ["/tmp"] });
      await expect(httpServer.start()).rejects.toThrow("Port in use");
      expect(httpServer.isRunning()).toBe(false);
    });

    it("should start with sse transport", async () => {
      const sseServer = new McpServer({
        transport: "sse",
        port: 8081,
        allowedIoRoots: ["/tmp"],
      });

      await sseServer.start();
      expect(sseServer.isRunning()).toBe(true);
      expect(mockHttpTransport.start).toHaveBeenCalled();
    });

    it("should throw on unknown transport", async () => {
      const badServer = new McpServer({
        transport: "unknown" as TransportType,
      });

      await expect(badServer.start()).rejects.toThrow(
        "Unknown transport: unknown",
      );
    });

    it("should not start twice", async () => {
      await server.start();
      await server.start(); // Should warn but not fail
      expect(server.isRunning()).toBe(true);
    });
  });

  describe("stop", () => {
    it("should stop the server", async () => {
      await server.start();
      expect(server.isRunning()).toBe(true);
      await server.stop();
      expect(server.isRunning()).toBe(false);
    });

    it("should stop active transport", async () => {
      const httpServer = new McpServer({ transport: "http", allowedIoRoots: ["/tmp"] });
      await httpServer.start();
      await httpServer.stop();
      expect(mockHttpTransport.stop).toHaveBeenCalled();
    });

    it("should safely handle transport stop errors", async () => {
      const httpServer = new McpServer({ transport: "http", allowedIoRoots: ["/tmp"] });
      await httpServer.start();

      mockHttpTransport.stop.mockRejectedValueOnce(new Error("Stop failed"));
      await httpServer.stop(); // Should not throw
      expect(httpServer.isRunning()).toBe(false);

      // cleanup for other tests
      mockHttpTransport.stop.mockResolvedValue(undefined);
    });

    it("should do nothing if not started", async () => {
      await server.stop(); // Should not throw
      expect(server.isRunning()).toBe(false);
    });

    it("should safely handle adapter disconnect errors", async () => {
      const mockAdapter = createMockMySQLAdapter();
      mockAdapter.disconnect = vi.fn().mockRejectedValue(new Error("Disconnect failed"));
      server.registerAdapter(
        mockAdapter,
      );
      await server.start();
      await server.stop(); // Should not throw
      expect(mockAdapter.disconnect).toHaveBeenCalled();
      expect(server.isRunning()).toBe(false);
    });

    it("should disconnect all adapters", async () => {
      const mockAdapter = createMockMySQLAdapter();
      server.registerAdapter(
        mockAdapter,
      );
      await server.start();
      await server.stop();
      expect(mockAdapter.disconnect).toHaveBeenCalled();
    });
  });

  describe("getConfig", () => {
    it("should return a copy of config", () => {
      const config1 = server.getConfig();
      const config2 = server.getConfig();
      expect(config1).not.toBe(config2);
      expect(config1).toEqual(config2);
    });
  });

  describe("getToolFilter", () => {
    it("should return tool filter config", () => {
      const filter = server.getToolFilter();
      expect(filter).toHaveProperty("enabledTools");
      expect(filter).toHaveProperty("rules");
    });
  });

  describe("isRunning", () => {
    it("should return false initially", () => {
      expect(server.isRunning()).toBe(false);
    });
  });

  describe("getSdkServer", () => {
    it("should return the SDK server instance", () => {
      const sdk = server.getSdkServer();
      expect(sdk).toBeDefined();
    });
  });

  describe("audit logger and backup manager", () => {
    it("should initialize audit logger and backup manager when enabled", async () => {
      const auditServer = new McpServer({
        auditConfig: {
          enabled: true,
          logPath: "test-mcp-server/index.jsonl",
          redact: false,
          auditReads: false,
          maxSizeBytes: 10485760,
          backup: {
            enabled: true,
            includeData: false,
            maxAgeDays: 30,
            maxCount: 10,
            maxDataSizeBytes: 100,
          },
        },
      });

      const mockAdapter = createMockMySQLAdapter() as unknown as Record<string, unknown>;
      mockAdapter.setAuditInterceptor = vi.fn();
      mockAdapter.setAuditLogger = vi.fn();
      mockAdapter.setBackupManager = vi.fn();

      auditServer.registerAdapter(
        mockAdapter as Parameters<typeof server.registerAdapter>[0],
      );

      await auditServer.start();
      await auditServer.stop();
      // Test ensures it doesn't crash during shutdown of audit components
      expect(auditServer.isRunning()).toBe(false);

      // Clean up the artifacts generated by this specific test
      try {
        const fs = await import("node:fs");
        const path = await import("node:path");
        const cwd = process.cwd();
        fs.rmSync(path.join(cwd, "test-mcp-server"), { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    });
  });
});

describe("createServer", () => {
  it("should create a server instance", () => {
    const server = createServer();
    expect(server).toBeInstanceOf(McpServer);
  });

  it("should accept custom config", () => {
    const server = createServer({ name: "test-server" });
    expect(server.getConfig().name).toBe("test-server");
  });
});

describe("parseMySQLConnectionString", () => {
  it("should parse basic connection string", () => {
    const config = parseMySQLConnectionString(
      "mysql://user:password@localhost:3306/testdb",
    );
    expect(config.type).toBe("mysql");
    expect(config.host).toBe("localhost");
    expect(config.port).toBe(3306);
    expect(config.username).toBe("user");
    expect(config.password).toBe("password");
    expect(config.database).toBe("testdb");
  });

  it("should handle default port", () => {
    const config = parseMySQLConnectionString(
      "mysql://user:password@localhost/testdb",
    );
    expect(config.port).toBe(3306);
  });

  it("should decode URL-encoded credentials", () => {
    const config = parseMySQLConnectionString(
      "mysql://user%40domain:p%40ss%2Fword@localhost/db",
    );
    expect(config.username).toBe("user@domain");
    expect(config.password).toBe("p@ss/word");
  });

  it("should parse query parameters as options", () => {
    const config = parseMySQLConnectionString(
      "mysql://user:pass@localhost/db?ssl=true&timeout=5000",
    );
    expect(config.options).toHaveProperty("ssl", "true");
    expect(config.options).toHaveProperty("timeout", "5000");
  });

  it("should handle different hosts", () => {
    const config1 = parseMySQLConnectionString(
      "mysql://u:p@host.docker.internal:3306/db",
    );
    expect(config1.host).toBe("host.docker.internal");

    const config2 = parseMySQLConnectionString(
      "mysql://u:p@192.168.1.100:3306/db",
    );
    expect(config2.host).toBe("192.168.1.100");

    const config3 = parseMySQLConnectionString(
      "mysql://u:p@db.example.com:3306/db",
    );
    expect(config3.host).toBe("db.example.com");
  });
});
