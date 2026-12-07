---
name: mysql-router
compatibility: "MySQL Router >= 26.10.0 (26.10.0.1 CPU; single-version model compatible with MySQL 8.4 LTS, 9.7 LTS, and 26.10+)"
metadata:
  version: "2.1.0"
  tags: "agent-skill"
description: |
  Production standards for MySQL Router, the lightweight middleware for transparent routing between applications and MySQL InnoDB Cluster servers.
  Use when configuring, troubleshooting, or making architectural decisions about HA routing, read/write splitting, Routing Guidelines, connection sharing, or cluster integration.
  Triggers on: "MySQL Router", "mysqlrouter", "mysqlrouter.conf", "Routing Guidelines", "connection_sharing", "InnoDB Cluster".
  Do NOT use for basic MySQL queries or schema design (`mysql`), ProxySQL (`proxysql`), MySQL Shell AdminAPI (`mysqlsh`), or PostgreSQL/SQLite.
---

# MySQL Router Production Standards

MySQL Router provides transparent routing between applications and MySQL servers, purpose-built for InnoDB Cluster high availability.

> [!CAUTION]
> **HITL GATE**: Obtain explicit user confirmation before running `mysqlrouter --bootstrap` against a live cluster (mutates `mysql_innodb_cluster_metadata` and overwrites manual TLS/routing config) or setting `MYSQL_ROUTER_INSECURE=true` outside local development.

## 1. Architecture & Bootstrap

- **Bootstrap-First**: Run `mysqlrouter --bootstrap user@primary:3306 --directory /etc/mysqlrouter --user mysqlrouter` for InnoDB Cluster deployments so Router auto-discovers topology, creates internal accounts, generates `mysqlrouter.conf`, and registers in `mysql_innodb_cluster_metadata`.
- **Dynamic Metadata Discovery**: Avoid hardcoding cluster node addresses in `mysqlrouter.conf`; rely on bootstrap + metadata cache polling (`performance_schema`) so failover topology updates automatically. Tune `ttl` (e.g., `ttl=0.5`) when faster failover detection is required.

## 2. Routing Strategies & Read/Write Splitting

| Strategy / Mode | Use Case | Default Port |
|---|---|---|
| `first-available` | Classic primary writes (failover to next available) | `6446` (R/W) |
| `round-robin` | Classic read distribution across replicas | `6447` (R/O) |
| `round-robin-with-fallback` | HA reads with primary fallback | — |
| `next-available` | Sticky connections | — |
| `read_write_splitting` (`access_mode=auto`) | Single-port transparent R/W splitting (`8.4` / `9.7` / `26.10+`) | `6450` (R/W split) |

- **Transparent Read/Write Splitting (`8.4` / `9.7` / `26.10+`)**: Prefer `[routing:bootstrap_rw_split]` on port `6450` (`access_mode = auto`, requiring `autocommit=1` for automatic read routing; runtime override via `ROUTER SET access_mode='read_write'|'read_only'|'auto'`) or use classic separate `6446` (R/W) and `6447` (R/O) ports when applications already split connections explicitly.
- **Routing Guidelines**: Manage dynamic cluster-wide routing rules via MySQL Shell AdminAPI (`cluster.routingGuidelines()` / `importRoutingGuideline()`) instead of hand-editing static route blocks.
- **Sidecar Deployment**: Deploy Router close to the application layer (e.g., as a sidecar container) to eliminate single points of failure and minimize hop latency.

## 3. Connection Sharing (`8.0.33+` / `8.4 LTS` / `9.7 LTS` / `26.10+`)

- **Mechanism**: Idle server connections are pooled and reused across client disconnects (governed by `connection_sharing_delay`) rather than torn down immediately.
- **Limitations**: Unsupported in `PASSTHROUGH` mode; sessions holding `GET_LOCK()` or relying on `LAST_INSERT_ID()` prevent safe sharing.
- **MCP Tool**: `mysql_router_pool_status` requires `connection_sharing=1` on at least one route to return pool data.

## 4. REST API & Monitoring

Enable the read-only JSON REST API across all required plugin sections (note `[http_auth_realm:default_realm]` and `[http_auth_backend:...]` managed via `mysqlrouter_passwd` must also be configured):

```ini
[rest_api]
require_realm = default_realm

[rest_router]
require_realm = default_realm

[rest_routing]
require_realm = default_realm

[rest_metadata_cache]
require_realm = default_realm

[rest_connection_pool]
require_realm = default_realm

[http_server]
port = 8443
ssl = 1
ssl_cert = /path/to/router-cert.pem
ssl_key = /path/to/router-key.pem
```

**Key Endpoints** (base path `/api/20190715`, configurable via `MYSQL_ROUTER_API_VERSION`):
- `/api/20190715/router/status` — Process health, version, uptime
- `/api/20190715/routes` — List all configured routes
- `/api/20190715/routes/{name}/status` — Route operational status
- `/api/20190715/routes/{name}/destinations` — Active routing nodes
- `/api/20190715/routes/{name}/connections` — Active connections per route
- `/api/20190715/routes/{name}/blockedHosts` — Blocked hosts per route
- `/api/20190715/routes/{name}/health` — Route health status
- `/api/20190715/connection_pool/{name}/status` — Connection pool metrics
- `/api/20190715/metadata/{name}/status` — Metadata cache status

**MCP Environment Variables:**
```bash
MYSQL_ROUTER_URL=https://localhost:8443
MYSQL_ROUTER_USER=admin
MYSQL_ROUTER_PASSWORD=your_password
MYSQL_ROUTER_API_VERSION=20190715
MYSQL_ROUTER_INSECURE=true  # Local self-signed certs only
```

**Observability & Ecosystem Integration:**
- **Datadog (`datadog`)**: Monitor `:8443/api/20190715/router/status` via Docker AD `http_check` (`skip_cert_verify: true`, `reported_hostname`) and ports `6446`/`6447`/`6450` via `tcp_check`. Expected TCP liveness disconnects appear as `classic::loop() processor failed: Bad message (generic:74)`.
- **OpenTelemetry (`opentelemetry`)**: When polling `/routes/{name}/connections` (`bytesToServer` / `bytesFromServer`) for an OTLP sidecar, emit active open-connection byte totals as **`gauge`** (not cumulative monotonic `sum`, which decreases when connections close).
- **Cluster Orchestration (`mysql-mcp-infrastructure`, `mysqlsh`)**: Use `stop_grace_period: 30s`, `depends_on` `cluster-healer` (`service_healthy`), and `bootstrap_ro.connection_sharing=1`.

## 5. TLS/SSL

Router handles two distinct encrypted segments:

```ini
[DEFAULT]
# Client-to-Router
client_ssl_mode = REQUIRED
client_ssl_cert = /path/to/router-cert.pem
client_ssl_key = /path/to/router-key.pem

# Router-to-Server
server_ssl_mode = REQUIRED
server_ssl_ca = /path/to/ca.pem
server_ssl_verify = VERIFY_IDENTITY  # Or VERIFY_CA when backend hostname differs from cert SAN/CN
```

- **MySQL Router `26.10.0` / `26.10.0.1` TLS Changes**: Older DHE-RSA cipher suites (`DHE-RSA-AES128-GCM-SHA256`, `DHE-RSA-AES256-GCM-SHA384`, `DHE-RSA-AES128-CCM`, `DHE-RSA-AES256-CCM`, `DHE-RSA-CHACHA20-POLY1305`) are dropped from defaults; explicitly set `client_ssl_cipher` / `server_ssl_cipher` / HTTP `ssl_cipher` only if legacy clients require them. Zero-downtime TLS hot-reloading (`mysqlrouter --reload-tls --pid=<PID>|--pid-file=<PATH>` or `SIGHUP`) reloads certificate/key/CA/CRL file contents at their existing paths; `mysqlrouter.conf`, TLS mode, and cipher changes still require a restart.

> [!WARNING]
> Running `--bootstrap` can overwrite manual TLS settings. Pass `--conf-set-option` during bootstrap to preserve custom TLS or `[destination_status]` settings.

## 6. Performance Tuning & Quarantine

- **`max_total_connections`**: Global limit (default: 512). Set to ~120% of peak `Max_used_connections` on the MySQL server to avoid per-thread RAM exhaustion.
- **Backend Quarantine (`[destination_status]`)**: Configure `error_quarantine_threshold` and `error_quarantine_interval` (replacing deprecated `unreachable_destination_refresh_interval`) via `--conf-set-option=destination_status.*` to isolate and re-probe flapping backends predictably.
- **Anti-Pattern**: Do not treat Router as a fix for application connection leaks; implement bounded connection pooling at the application layer.

## 7. Docker Deployment

- **Official Image**: `container-registry.oracle.com/mysql/community-router:26.10.0` (or `26.10.0.1` security patch; single-version 26.x release model backward-compatible with MySQL 8.4 LTS and 9.7 LTS clusters).
- **Env-Driven Bootstrap**: Use `MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, and mount `/etc/mysqlrouter` to persist bootstrapped config across restarts.
- **Ordering**: In Compose, use `depends_on` with health checks so Router waits for InnoDB Cluster health before bootstrapping.

## 8. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Connection refused | Router daemon not running or ports blocked | Verify `mysqlrouter` process and firewall rules |
| Stale metadata / failed failover | Metadata cache TTL too high | Lower `ttl` (e.g., `0.5`) for faster topology checks |
| SSL errors | Self-signed certs without skip flag | Set `MYSQL_ROUTER_INSECURE=true` in local dev |
| No destinations | Backend servers unhealthy or quarantined | Check backend MySQL instance health and `[destination_status]` |

> [!IMPORTANT]
> Applications must handle disconnects and retry connection establishment during failover; Router does not replay in-flight queries that fail mid-failover.

## 9. Related Skills

`mysqlsh` (AdminAPI cluster bootstrap & Routing Guidelines), `proxysql` (upstream multiplexing & admin pooling), `mysql-mcp-infrastructure` (Docker test topology), `datadog`, and `opentelemetry`.
