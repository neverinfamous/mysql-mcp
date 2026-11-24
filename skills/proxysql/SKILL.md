---
name: proxysql
version: 2.0.0
compatibility: ProxySQL >= 3.0.12 (Stable GA); MySQL/MariaDB and PostgreSQL Admin clients (mysql, psql)
tags:
  - "agent-skill"
triggers:
  - ProxySQL
  - proxysql
  - "ProxySQL 3"
  - "ProxySQL hostgroup"
  - "ProxySQL read-write splitting"
  - connection multiplexing
  - query routing
  - mysql_servers
  - mysql_query_rules
  - pgsql_servers
  - pgsql_query_rules
exclude:
  - "MySQL Router"
  - PgBouncer
  - "generic MySQL or PostgreSQL queries without ProxySQL context"
  - "ORM-managed migrations"
  - SQLite
description: >-
  Production standards for ProxySQL (v3.0.12 Stable), a high-performance MySQL, MariaDB, and PostgreSQL proxy for connection multiplexing, query routing, caching, causal reads, and firewalling. Use when configuring, troubleshooting, or tuning ProxySQL hostgroups, admin tables (`mysql_*`/`pgsql_*`), or query rules. Triggers on: "ProxySQL", "proxysql", "connection multiplexing", "query routing", "pgsql_servers". Do NOT use for MySQL Router, PgBouncer, or generic MySQL or PostgreSQL queries, schema design, or ORM migrations without ProxySQL context (use `mysql`, `mysql-router`, or `postgres` skills).
references:
  - mysql
  - postgres
  - mysql-mcp
---

# ProxySQL Production Standards (v3.0.12 Stable)

ProxySQL is a high-performance SQL proxy providing connection multiplexing, query routing, caching, causal-read awareness, and firewalling across **MySQL/MariaDB** and **PostgreSQL** (native in **3.0+**). Target **v3.0.12 Stable (GA)** for production deployments (`3.1.x` is the **Innovative** short-term feature track and `4.0.x` is prerelease; note that `mysql-passthrough_auth_enabled` is gated to `3.1.x`/`4.0.x` and rejected on `3.0.x` Stable).

## 1. Architecture & Three-Layer Configuration

ProxySQL uses a three-layer configuration system for zero-downtime dynamic updates (parallel tables exist for `mysql_*` and `pgsql_*`):

| Layer | Purpose | Mutability |
|---|---|---|
| **MEMORY** | Staging area (in-memory SQLite `main`). Edits here do NOT affect live traffic. | Read/Write |
| **RUNTIME** | Active in-memory structures used by worker threads. Dictates live proxy behavior. | Read-only (via `LOAD`) |
| **DISK** | Persistent SQLite DB (`proxysql.db`). Survives restarts. | Via `SAVE` |

**Configuration Workflow:**
```sql
-- 1. Stage changes in MEMORY
INSERT INTO mysql_servers (hostgroup_id, hostname, port) VALUES (0, 'primary', 3306);

-- 2. Activate in RUNTIME (in 3.0.10+, LOAD VARIABLES reports Updated/Rejected/Unknown counts)
LOAD MYSQL SERVERS TO RUNTIME;

-- 3. Persist to DISK so changes survive restarts
SAVE MYSQL SERVERS TO DISK;
```

> [!CAUTION]
> Modifying admin tables without `LOAD <MODULE> TO RUNTIME` has zero live effect; omitting `SAVE <MODULE> TO DISK` loses changes on restart. For PostgreSQL tables, run `LOAD PGSQL <MODULE> TO RUNTIME;` and `SAVE PGSQL <MODULE> TO DISK;`.

> [!WARNING]
> Listener and threading globals (such as `mysql-interfaces`, `pgsql-interfaces`, `mysql-threads`, `pgsql-threads`) require `SAVE ... TO DISK` **and** a service restart. `SAVE CONFIG` / `LOAD ... FROM CONFIG` (3.0.10+) supports complete round-tripping across firewall, fast-routing, server SSL, and PostgreSQL hostgroup tables.

## 2. Connection Multiplexing & Session Tracking

Multiplexing lets thousands of client connections share a compact backend pool.

**Anti-Patterns That Pin Connections (Disable Multiplexing):**
- Uncommitted transactions (`BEGIN` without `COMMIT`/`ROLLBACK`)
- Temporary tables, `LOCK TABLES`, or cursor/prepared-statement holds
- Unmanaged user-defined variables (`SET @var`) or session state (`SET FOREIGN_KEY_CHECKS`)

- **Close prepared statements promptly** and keep transactions short.
- **Session-Variable Tracking (3.0.8+):** Configure `mysql-session_track_variables` (`0`/`DISABLED`, `1`/`OPTIONAL`, or `2`/`ENFORCED`) so ProxySQL consumes MySQL's native `session_track_system_variables` and `session_track_state_change` `OK`-packet notifications and applies backoff around incompatible servers.
- **User-Variable & GTID Learning (3.0.11+):** Opt-in `mysql-user_variable_tracking` (simple literal `@var` assignments) and `mysql-update_gtid_from_ok` (`OK`-packet GTID learning) reduce unnecessary connection pinning.
- **Saturation & Pipelining (3.0.9–3.0.12):** ProxySQL 3.0.9 adds a backend-pool session scheduler to bound tail latency under saturation; 3.0.12 queues pipelined MySQL commands in order and prevents unsafe query retries after partial results have already reached the client.

## 3. Query Routing, Causal Reads & Subnet Rules

Routing is evaluated in `mysql_query_rules` (or `pgsql_query_rules`) ordered by ascending `rule_id`:

- Place specific rules (e.g., `^SELECT .* FOR UPDATE`) at lower `rule_id`s and catch-all rules (`^SELECT`) at higher `rule_id`s.
- Prefer `match_digest` (normalized digest) over `match_pattern` (full SQL regex) and set `apply=1` to stop evaluation on first match.
- **CIDR Subnet Matching (3.0.12+):** `client_addr` and `proxy_addr` accept IPv4/IPv6 CIDR network prefixes alongside literal IPs.
- **Causal Reads — MySQL & MariaDB (3.0.11–3.0.12):** Supports both MySQL `UUID:sequence` GTIDs and MariaDB `domain-server-sequence` transaction IDs (via `mysql-default_session_track_gtids=OWN_GTID`) to route reads only to caught-up replicas. Exclude freshness-sensitive queries from the text query cache so TTL cache hits do not bypass causal-read checks.
- **Per-Hostgroup Timeouts & Parser (3.0.9–3.0.10+):** Set `default_query_timeout` inside `mysql_hostgroup_attributes.hostgroup_settings` JSON (precedence: per-rule `timeout` > per-hostgroup `default_query_timeout` > global `mysql-default_query_timeout`). ProxySQL 3.0.9+ also includes an optional AST SQL parser (`ParserSQL`, disabled by default).

```sql
-- Route FOR UPDATE to writer hostgroup 0; route other SELECTs to reader hostgroup 1
INSERT INTO mysql_query_rules (rule_id, active, match_digest, destination_hostgroup, apply)
VALUES (1, 1, '^SELECT .* FOR UPDATE', 0, 1),
       (2, 1, '^SELECT', 1, 1);

LOAD MYSQL QUERY RULES TO RUNTIME;
SAVE MYSQL QUERY RULES TO DISK;
```

## 4. Native PostgreSQL Proxy (3.0.0–3.0.12)

ProxySQL 3.0+ natively proxies PostgreSQL alongside MySQL on dedicated ports and admin tables:

- **Default Ports:** `6132` (PostgreSQL-compatible Admin interface: `psql -h 127.0.0.1 -p 6132 -U admin -d admin`) and `6133` (client query traffic via `pgsql-interfaces`).
- **Admin Tables:** `pgsql_servers`, `pgsql_users`, `pgsql_query_rules`, `pgsql_variables`, `pgsql_hostgroup_attributes`, and `pgsql_servers_ssl_params`. Supports `psql` meta-commands (`\d`, `\dt`, `\l`) in Admin (3.0.6+).
- **Unix Sockets (3.0.10+):** `pgsql_servers` rows with `port=0` connect to the Unix-domain socket path specified in `hostname`.
- **Authentication & TLS:** Supports cleartext, MD5, and `SCRAM-SHA-256` (default `pgsql-authentication_method=3` requires SCRAM; 3.0.12+ accepts stored `SCRAM-SHA-256` verifiers and PostgreSQL `md5` secrets), plus per-server backend SSL parameters (`pgsql_servers_ssl_params`).

```sql
INSERT INTO pgsql_servers (hostgroup_id, hostname, port, status)
VALUES (1, '10.0.0.1', 5432, 'ONLINE'), (2, '10.0.0.2', 5432, 'ONLINE');
LOAD PGSQL SERVERS TO RUNTIME;
SAVE PGSQL SERVERS TO DISK;
```

## 5. Query Cache

ProxySQL provides transparent result caching with TTL-only eviction (no automatic invalidation):

- Cache only stable, frequent, expensive `SELECT` queries; cap `mysql-query_cache_size_MB` conservatively (e.g., `256`–`512`).
- Never cache indiscriminately or cache causal-read / freshness-critical queries; incompatible with prepared statements in 3.0.x GA.

## 6. Backend Server Management & High Availability

```sql
INSERT INTO mysql_servers (hostgroup_id, hostname, port, weight, max_connections)
VALUES (0, 'primary', 3306, 1000, 100),
       (1, 'replica1', 3306, 500, 100),
       (1, 'replica2', 3306, 500, 100);
LOAD MYSQL SERVERS TO RUNTIME;
SAVE MYSQL SERVERS TO DISK;
```

- **Health & Shunning:** Monitor checks (`mysql-monitor_ping_interval`, replication lag, read-only status) complement instant runtime shunning when live query execution fails.
- **InnoDB Cluster / Group Replication:** `mysql_group_replication_hostgroups` auto-tracks primary/replica roles and shuns lagging members.
- **Managed Cloud HA (3.0.9–3.0.10):** Supports AWS RDS Blue/Green deployment monitoring (`mysql.rds_topology`) and AWS Aurora replica autopurge.

## 7. User Management & Authentication

- **`caching_sha2_password`:** Supported for both frontend and backend MySQL connections (require TLS when using hashed credentials).
- **Dual Passwords (3.0+):** Supports dual passwords for zero-downtime user credential rotation.
- Always run `LOAD MYSQL USERS TO RUNTIME; SAVE MYSQL USERS TO DISK;` (or `PGSQL USERS`) after user changes.

## 8. Query Digest & Analytics

```sql
SELECT digest, SUBSTR(digest_text, 1, 80), count_star, sum_time,
       sum_time / count_star AS avg_time_us
FROM stats_mysql_query_digest
ORDER BY avg_time_us DESC LIMIT 20;
```

- PostgreSQL uses a dedicated tokenizer (`stats_pgsql_query_digest`, 3.0.4+).
- On 3.0.10+, prefer time-based pruning (`PURGE stats_mysql_query_digest TO <unix_timestamp>;`) over `DELETE` when preserving recent digest baselines.

## 9. ProxySQL Cluster

- Peer-to-peer checksum sync keeps `mysql_query_rules`, `mysql_servers`, `mysql_users`, and variables aligned across ProxySQL nodes using unique `admin-cluster_username` credentials.
- **PostgreSQL Cluster Sync (3.0.8+):** Natively synchronizes `pgsql_query_rules`, `pgsql_servers`, `pgsql_users`, `pgsql_variables`, and `pgsql_servers_ssl_params`.

## 10. Security & Destructive Operations (HITL Gate)

- **Upgrade Baseline (`v3.0.12+`):** Embeds OpenSSL 3.5.7 and patches eight published security advisories (4 High, 4 Medium) covering auth packets, PROXY protocol v1, compressed packets, and malformed client frames.
- **Admin Isolation:** Restrict ports `6032` (MySQL Admin) and `6132` (PgSQL Admin) to management networks only; rotate **both** default `admin:admin` and `radmin:radmin` credentials in `admin-admin_credentials` immediately; enforce TLS on both frontend and backend legs.
- **Firewall Whitelist:** Build rules in `DETECTING` mode before switching to `PROTECTING`.

> [!CAUTION]
> **HITL GATE**: Ask for explicit user confirmation before executing destructive or traffic-disrupting Admin commands in live environments — including `DELETE FROM mysql_servers` / `pgsql_servers` / `mysql_users` / `pgsql_users`, dropping active query rules, rolling back state with `LOAD ... FROM DISK` / `FROM CONFIG`, switching firewall mode to `PROTECTING`, or issuing `PROXYSQL SHUTDOWN` / `RESTART` / `STOP` / `KILL`.

## 11. MCP Configuration, Docker & Performance Tuning

```bash
PROXYSQL_HOST=localhost
PROXYSQL_PORT=6032
PROXYSQL_USER=<admin-or-radmin-user>   # use radmin for remote Admin when admin is localhost-only
PROXYSQL_PASSWORD=<your-admin-password>
```

- **Docker Conventions:** Local test stacks (e.g., `mysql-mcp`) run `proxysql/proxysql:3.0.12` with `--idle-threads` and mount `proxysql.cnf` read-only (`:ro`) so runtime saves do not mutate host config files. Sidecar pods minimize hop latency (`localhost:6033` for MySQL, `localhost:6133` for PostgreSQL); centralized deployments simplify pool sharing.
- **Observability & Ecosystem Integration:** See `datadog` for Docker AD `proxysql` check setup (port `6032`, `radmin`, `additional_metrics`), using `"group": "*"` on `check_status` widgets (since `%%host%%` resolves to the container IP rather than `localhost`), and expected `1064`/`1539` test-suite logs; see `mysql-mcp-infrastructure`, `mysql-router`, and `mysqlsh` for InnoDB Cluster topology and `stop_grace_period: 30s` shutdown rules.
- **Tuning:** Size `mysql-threads` to CPU cores, tune `mysql-connect_timeout_server` / `mysql-connection_max_age_ms` using query digest telemetry, enable MySQL `zstd` compression (3.0.7+) for WAN/heavy payloads, and keep regex rules minimal.
