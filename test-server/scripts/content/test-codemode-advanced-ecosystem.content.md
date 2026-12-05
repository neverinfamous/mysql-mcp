## Group Focus: ecosystem (cluster, router, proxysql, shell)

> **Target `mysql-ecosystem` Server**: Execute all `mysql_execute_code` calls below against `ServerName: "mysql-ecosystem"` (never against the standard `mysql` server).

This document provides deterministic Code Mode stress tests covering `mysql.cluster.*`, `mysql.router.*`, `mysql.proxysql.*`, and `mysql.shell.*` edge cases, concurrency, sandbox I/O boundaries, and graceful degradation.

## Tasks

### 1. Cluster & Group Replication Code Mode Edge Cases (`mysql.cluster.*`)
- In a single `mysql_execute_code` block, run `await Promise.all([mysql.cluster.grStatus(), mysql.cluster.grMembers(), mysql.cluster.grPrimary(), mysql.cluster.clusterStatus({ summary: true }), mysql.cluster.clusterInstances({ limit: 100 }), mysql.cluster.clusterTopology(), mysql.cluster.clusterRouterStatus({ summary: true }), mysql.cluster.clusterSwitchover()])`.
- Verify every returned object has exact expected fields (`currentPrimary` present on `clusterSwitchover()` — `null` if none, never `undefined`; `isStale` / `staleCount` on `clusterRouterStatus({ summary: true })`; `source: "group_replication"` fallback when cluster metadata is absent; or structured `{ success: false, code: "EXTENSION_MISSING" }` when Group Replication/InnoDB Cluster is inactive).
- Test invalid `limit: 0` / `-1` on `mysql.cluster.clusterInstances()` and verify structured `{ success: false, code: "VALIDATION_ERROR" }` without throwing raw exceptions.

### 2. MySQL Router Concurrent Fan-Out & 404/Unreachable Degradation (`mysql.router.*`)
- Execute `mysql.router.status()`, `mysql.router.routes()`, and `mysql.router.metadataStatus({ metadataName: "bootstrap" })` in Code Mode; dynamically inspect discovered route names (e.g., `bootstrap_rw`, `bootstrap_ro`) and fan out `Promise.all` across `routeStatus`, `routeHealth`, `routeConnections`, `routeDestinations`, and `routeBlockedHosts` within the `16`-RPC concurrency cap.
- Call `mysql.router.routeStatus({ routeName: "__nonexistent_route__" })` and `mysql.router.poolStatus({ poolName: "__missing_pool__" })` and assert structured `{ success: false, error, code, category }` degradation (never raw unhandled exceptions).

### 3. ProxySQL Admin & Credential Redaction Parity (`mysql.proxysql.*`)
- Execute `mysql.proxysql.status({ summary: true })`, `mysql.proxysql.runtimeStatus({ summary: true })`, `mysql.proxysql.servers()`, `mysql.proxysql.connectionPool()`, `mysql.proxysql.users()`, `mysql.proxysql.globalVariables({ limit: 10 })`, `mysql.proxysql.queryRules({ limit: 10 })`, and `mysql.proxysql.processList()` inside Code Mode.
- Verify password/credential fields in `globalVariables` and `runtimeStatus` are redacted, and verify invalid `limit: -1` or unreachable ProxySQL returns structured `{ success: false, error }` payloads.

### 4. MySQL Shell Sandbox I/O & Readonly/DryRun Guardrails (`mysql.shell.*`)
- Execute `mysql.shell.version()` and `mysql.shell.dumpSchemas({ schemas: ["mysql"], outputUrl: "../../etc/passwd", dryRun: true })` plus `mysql.shell.exportTable({ schema: "testdb", table: "test_users", outputUrl: "/nonexistent-root/evil.csv" })` inside Code Mode.
- Assert that path traversal and out-of-sandbox paths return structured `{ success: false, code: "SECURITY_ERROR" }` without leaking host paths or stack traces.
- Verify `mysql.shell.checkUpgrade()` returns either a structured report (`errorCount`, `warningCount`, `noticeCount`) or structured `{ success: false, error }` on version mismatch / missing `mysqlsh` binary.

### 5. Failure Aggregation Contract
- Collect any assertion mismatches across Tasks 1–4 into a `failures: string[]` array and assert `failures.length === 0` (reporting exact failure messages if non-empty).
