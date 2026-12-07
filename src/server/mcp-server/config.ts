import type { McpServerConfig, DatabaseConfig } from "../../types/index.js";
import { VERSION } from "../../version.js";

/**
 * Default server configuration
 */
export const DEFAULT_CONFIG: McpServerConfig = {
  name: "mysql-mcp",
  version: VERSION,
  transport: "stdio",
  databases: [],
};

/**
 * Parse database configuration from connection string
 */
export function parseMySQLConnectionString(
  connectionString: string,
): DatabaseConfig {
  // Parse mysql://user:password@host:port/database
  const url = new URL(connectionString);
  if (url.protocol !== "mysql:") {
    throw new Error(`Invalid MySQL connection string protocol: ${url.protocol}`);
  }

  let port = 3306;
  if (url.port !== "") {
    if (!/^[1-9]\d*$/.test(url.port)) {
      throw new Error(`Invalid MySQL connection string port: ${url.port}`);
    }
    const parsedPort = Number(url.port);
    if (!Number.isSafeInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error(`Invalid MySQL connection string port: ${url.port}`);
    }
    port = parsedPort;
  }

  return {
    type: "mysql",
    host: url.hostname,
    port,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)), // Remove leading /
    options: Object.fromEntries(url.searchParams),
  };
}
