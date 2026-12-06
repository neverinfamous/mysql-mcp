# mysql-mcp Scripts

[![GitHub Release](https://img.shields.io/github/v/release/neverinfamous/mysql-mcp)](https://github.com/neverinfamous/mysql-mcp) [![npm](https://img.shields.io/npm/v/@neverinfamous/mysql-mcp.svg)](https://www.npmjs.com/package/@neverinfamous/mysql-mcp) [![Docker Pulls](https://img.shields.io/docker/pulls/writenotenow/mysql-mcp)](https://hub.docker.com/r/writenotenow/mysql-mcp)
[![MCP](https://img.shields.io/badge/MCP-Registry-green.svg)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.neverinfamous/mysql-mcp) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

> **Value Proposition**
> Accelerate your database orchestration with enterprise-grade reliability. This suite of scripts empowers administrators and AI agents. Manage, validate, and recover the mysql-mcp ecosystem. Deploy InnoDB test clusters easily. Dynamically compile server instructions.

## 🚀 Cluster Management

These scripts manage the InnoDB Cluster topology.

### `test-server/infrastructure/scripts/heal-primary.mjs`

Recovers the InnoDB Cluster after a **complete outage** or loss of primary quorum (for example, after a host reboot).

**When to use:** Tools return `"super-read-only"` errors, cluster topology shows all nodes `OFFLINE`, or E2E write-dependent tests fail.

**When NOT needed:** Partial outages (single node restart) auto-recover via `group_replication_start_on_boot=ON`.

```bash
# Recover primary / reboot cluster from complete outage
pnpm run heal:cluster
# Or directly:
node test-server/infrastructure/scripts/heal-primary.mjs
```

Related cluster lifecycle scripts in `test-server/infrastructure/scripts/`:
- `check-status.mjs` — inspects InnoDB Cluster member states, Router, and ProxySQL health
- `recreate-ecosystem.mjs` — tears down and recreates the full Docker stack from `test-server/infrastructure/docker-compose.yml`

**Prerequisites:**

- MySQL Shell (`mysqlsh`) in `PATH` or inside `mysql-node1`
- Docker containers created from `test-server/infrastructure/docker-compose.yml`

### Diagnosing Cluster Issues

| Symptom                            | Cause                            | Fix                                                          |
| ---------------------------------- | -------------------------------- | ------------------------------------------------------------ |
| `super_read_only` errors           | GR offline, no primary elected   | `pnpm run heal:cluster`                                      |
| E2E tests skip write tests       | Same as above                    | Same as above                                                |
| All topology members OFFLINE       | Complete outage (machine reboot) | Same as above                                                |
| Single node MISSING                | Node fell out of group           | `node test-server/infrastructure/scripts/check-status.mjs`   |
| `UNREACHABLE` members after reboot | Docker network not ready         | Wait 30s, then run `pnpm run heal:cluster`                   |

### Cluster Architecture

```text
Ports:  3307 → node1 (PRIMARY)    3308 → node2 (SECONDARY)    3309 → node3 (SECONDARY)
Router: 6446 (RW) / 6447 (RO) / 8443 (REST API)
Config: test-server/infrastructure/docker-compose.yml
```

### Key Settings

- `group_replication_start_on_boot=ON` — auto-rejoin on container restart
- `group_replication_bootstrap_group=OFF` — no auto-bootstrap (safety)

## 🛠️ MCP Server Validation

These scripts are used to validate MCP server behavior dynamically:

### `test-server/infrastructure/scripts/reset-database.mjs`

Resets the `testdb` database with fresh seed data. This cleans up test tables before running new tests.
By default, it verifies all tables were created and populated correctly.

```bash
# Reset default test database
node test-server/infrastructure/scripts/reset-database.mjs

# Skip table verification step
node test-server/infrastructure/scripts/reset-database.mjs --SkipVerify

# Target the InnoDB Cluster instead of standalone MySQL
node test-server/infrastructure/scripts/reset-database.mjs --Cluster
```


### `test:zod` (Vitest Zod Boundary Suite)

`src/__tests__/zod-boundary.test.ts` registers all tools over `InMemoryTransport`, validates `inputSchema` integrity, and sends invalid Zod types to every tool to ensure `VALIDATION_ERROR` payloads never leak raw `-32602` JSON-RPC errors.

```bash
pnpm run test:zod
```

### Filter-aware instructions

`src/server/mcp-server/__tests__/filter-instructions.test.ts` checks that `--tool-filter` includes or excludes instruction sections and the matching `mysql://help` groups. Run it with Vitest:

```bash
pnpm exec vitest run src/server/mcp-server/__tests__/filter-instructions.test.ts
```

### Migrated Vitest & Playwright Verification Suites

The legacy `scripts/test-*.mjs` and `scripts/verify-schemas.mjs` scripts have been migrated into the Vitest and Playwright test suites:

- **Tool annotations & `outputSchema` parity**: `pnpm exec vitest run src/__tests__/tool-annotations.test.ts`
- **Zod boundary contract (`test:zod`)**: `pnpm run test:zod`
- **Prompts (`prompts/get`)**: `pnpm exec playwright test tests/e2e/prompts.spec.ts`
- **Progress notifications & chunk streaming**: `pnpm exec playwright test tests/e2e/progress.spec.ts`
- **HTTP session lifecycle & `/health` `activeSessions`**: `pnpm exec playwright test tests/e2e/sessions.spec.ts`
- **Resource subscriptions**: `pnpm exec playwright test tests/e2e/subscriptions.spec.ts`
- **Wire `outputSchema` & tool execution**: `pnpm exec playwright test tests/e2e/tools.spec.ts`

### `test-server/infrastructure/scripts/teardown.ts`

Global teardown script for E2E testing. Cleans up test artifacts like SQLite database files. Removes WAL/SHM files generated during test execution.

```bash
pnpm exec tsx test-server/infrastructure/scripts/teardown.ts
```

### `test-server/infrastructure/scripts/redis-setup.ts`

Global setup script for E2E testing. Initializes the Redis test container needed for distributed rate limiting tests. Runs automatically via Vitest's `globalSetup`.

```bash
pnpm exec tsx test-server/infrastructure/scripts/redis-setup.ts
```

## ⚙️ Maintenance & Architecture



### `generate-server-instructions.ts`

Compiles markdown files from `src/constants/instructions/markdown/*.md` into multiple distinct `src/constants/instructions/*.ts` constants, rather than a single module. Provides MCP server with `mysql://help` resource content.

```bash
pnpm run generate:instructions
```

### `run-checks.ts`

Runs cached ESLint across `src/`, `scripts/`, and `test-server/scripts/`, enforces the 500-line ceiling (`checkFileLengths()` across `src/`, `scripts/`, `tests/`, and first-party `skills/`, failing above 500 lines with advisories at 451–500 lines), runs `tsgo --noEmit`, executes `scripts/update-code-map.ts` on full runs, and records `.test-output/health-status.json`.

```bash
pnpm run lint
pnpm run typecheck
pnpm exec tsx scripts/run-checks.ts
```

### `update-code-map.ts`

Regenerates the tool-group inventory tables and counts in `test-server/code-map.md` from `src/filtering/tool-constants.ts`.

```bash
pnpm run generate:code-map
```

### `update-badges.ts`

Updates Coverage and E2E badges in `README.md` and `DOCKER_README.md` from `.test-output/coverage/coverage-summary.json` and `.test-output/playwright-results.json`, guards against partial Playwright runs (`--allow-partial` to override), skips `release/*` branches, and auto-commits updated doc files unless `--no-commit` or `GITHUB_ACTIONS` is set. Runs automatically at the end of `pnpm run test:coverage` (`--coverage-only`) and `pnpm run test:e2e` (`--e2e-only`).

```bash
pnpm run test:badges
pnpm exec tsx scripts/update-badges.ts --no-commit
```
