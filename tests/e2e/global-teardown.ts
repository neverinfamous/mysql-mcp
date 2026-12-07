import { cleanupMysqlMcpE2eServers } from "../../test-server/infrastructure/scripts/cleanup-ports.js";
import teardownArtifacts from "../../test-server/infrastructure/scripts/teardown.js";

/**
 * Playwright global teardown for mysql-mcp E2E tests.
 * Terminates any orphaned mysql-mcp E2E HTTP servers first so file locks are
 * released before cleaning up temporary SQLite/JSONL test artifacts.
 */
export default async function globalTeardown(): Promise<void> {
  await cleanupMysqlMcpE2eServers(false);
  await teardownArtifacts();
}
