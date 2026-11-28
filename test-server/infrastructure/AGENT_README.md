# MySQL Ecosystem Setup Guide (Test Environment)

**🤖 AGENT OPTIMIZED README**

_Updated: November 2026_

This guide explains how to spin up, manage, and troubleshoot the unified MySQL test ecosystem (InnoDB Cluster, Async Replica, Redis, MySQL Router, ProxySQL) used for E2E and observability validation.

> **Note on Datadog:** This environment includes full Datadog Agent monitoring with host-level system metrics (CPU, memory, disk, I/O, load, network), Docker container monitoring, process collection, eBPF system-probe (network performance monitoring), APM tracing, and database integrations (MySQL, Redis, ProxySQL). Native Prometheus and Grafana are also available as secondary observability.

---

## 1. Quick Start: Recreating the Cluster

The entire process of tearing down, spinning up the containers, and bootstrapping Group Replication is automated and idempotent.

```powershell
cd test-server/infrastructure
node scripts/recreate-ecosystem.mjs
```

This single self-contained script handles the entire lifecycle:
- `recreate-ecosystem.mjs`: Single self-contained script that automates the entire lifecycle: dynamic container discovery, orphaned container cleanup, external network peer detach/reattach, teardown omitting `-v` on `docker compose down` so persistent `dozzle-data:/data` (`:8080`) survives while transient MySQL/Prometheus volumes are purged, startup, InnoDB Cluster bootstrap (with retry/healing), async replica setup, and database seeding.
- `check-status.mjs`: Dynamically discovers containers from `docker-compose.yml` and validates their health across 9 sections, including InnoDB Cluster quorum, async replica, Router/ProxySQL/Redis, Prometheus/Grafana/Loki/Alloy, Datadog checks, `mysql-mcp-exporter`, and `testdb` integrity.
- `reset-database.mjs`: Drops and recreates the `testdb` for E2E testing on `mysql-node1`. Catches `super_read_only` locks and aborts.
- `heal-primary.mjs`: Un-sticks the primary node from a `super_read_only` lock by cycling the cluster primary election. Run this if `reset-database.mjs` or `check-status.mjs` flags a read-only lock.
- Wait for all MySQL nodes to be healthy (up to 60 retries).
- Bootstrap the InnoDB Cluster: create on primary, add secondaries with clone recovery.
- Auto-heal with `rebootClusterFromCompleteOutage()` if the cluster appears unstable.
- Leverage the `cluster-healer` service for ongoing background auto-recovery and `group_seeds` normalization.
- Seed the test database via `reset-database.mjs`.

### Verifying Ecosystem Health
Before running E2E tests, you can verify that all necessary containers are healthy and that the InnoDB cluster quorum is fully `ONLINE` by running:
```powershell
node scripts/check-status.mjs
```

---

## 2. Architecture Overview

This ecosystem includes all necessary components to validate the `mysql-mcp` enterprise architecture:

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                Docker Network: unified-database-ecosystem-net                 │
│                                                                              │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐                       │
│  │ mysql-node1  │  │ mysql-node2  │  │ mysql-node3  │                       │
│  │   PRIMARY    │  │  SECONDARY   │  │  SECONDARY   │                       │
│  │  Port: 3307  │  │  Port: 3308  │  │  Port: 3309  │                       │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘                       │
│         │                 │                 │                                │
│         ├────────────┬────┴─────────────────┘                                │
│         ▼            ▼                                                       │
│ ┌───────────────────┐  [ 🔧 cluster-healer service (Auto-recovery) ]         │
│ │mysql-async-replica│             ▼                                          │
│ │    Port: 3310     │   ┌──────────────────┐           ┌──────────────┐      │
│ └───────────────────┘   │   MySQL Router   │           │   ProxySQL   │      │
│                         │ RW:6446 RO:6447  │           │ Admin: 6032  │      │
│                         │ XRO:6448 API:8443│           │ Data:  6033  │      │
│                         └──────────────────┴───────────┴──────────────┘      │
│                                                                              │
│            ┌──────────────────┐           ┌──────────────┐                   │
│            │    Prometheus    │           │   Grafana    │                   │
│            │   Port: 9090     │           │  Port: 3001  │                   │
│            └──────────────────┘           └──────────────┘                   │
│                                                                              │
│            ┌──────────────────┐           ┌──────────────┐                   │
│            │       Loki       │           │  Grafana     │                   │
│            │   Port: 3100     │           │  Alloy       │                   │
│            └──────────────────┘           └──────────────┘                   │
│                                                                              │
│            ┌──────────────────┐           ┌────────────────────────┐         │
│            │mysql-mcp-exporter│           │ mysql-router-telemetry │         │
│            │   Port: 3000     │           │                        │         │
│            └──────────────────┘           └────────────────────────┘         │
│                                                                              │
│       ┌──────────────┐                                                       │
│       │ Redis Server │                                                       │
│       │  Port: 6379  │                                                       │
│       └──────────────┘                                                       │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Disaster Recovery & Operations

### Data Reset (Re-seed E2E Test DB)
If you need to re-seed the `testdb` for the E2E tests without tearing down the entire cluster:
```powershell
node scripts/reset-database.mjs
```

### Cluster Healer Service
The environment runs a `cluster-healer` Docker sidecar service that automatically monitors the MySQL cluster and handles disaster recovery.

- **How it works:** It polls all 3 nodes every 30 seconds.
- **Complete Outage:** If the cluster loses quorum (all nodes down), it executes `dba.rebootClusterFromCompleteOutage('mcpCluster')` via `mysqlsh`.
- **Individual Node Drops:** If a node falls offline or gets out of sync, it forces a rejoin via `STOP GROUP_REPLICATION` and `START GROUP_REPLICATION`.

To view its logs and check recovery actions:
```powershell
docker logs -f cluster-healer
```

### Host Restart Resilience
All containers are configured with `restart: unless-stopped`. This ensures that they seamlessly survive host laptop reboots or Docker daemon restarts without manual intervention.

---

## 4. Connection Details

### MySQL (via InnoDB Cluster)
| Property | Value |
|---|---|
| Primary (R/W) | `localhost:3307` |
| Read Replicas (R/O) | `localhost:3308`, `localhost:3309` |
| Async Replica (R/O) | `localhost:3310` |
| User | `root` |
| Password | `root` |

### MySQL Router
| Property | Value |
|---|---|
| REST API URL | `https://localhost:8443` |
| REST API User | `rest_api` |
| REST API Password | `router_api` |
| RW Routing Port | `6446` (→ PRIMARY) |
| RO Routing Port | `6447` (→ SECONDARY) |
| X-Protocol RO Port | `6448` (→ SECONDARY) |

### Observability & Tools
| Property | URL |
|---|---|
| Prometheus | `http://localhost:9090` |
| mysql-mcp-exporter | `http://localhost:3000` |
| mysql-router-telemetry | (Background scraper) |
| Loki | `http://localhost:3100` |
| Grafana Alloy | `http://localhost:12345` (internal HTTP status) |
| Grafana | `http://localhost:3001` (admin/admin) |
| Dozzle (Logs) | `http://localhost:8080` |
| Adminer (DB UI) | `http://localhost:8081` (Server: `mysql-node1`, User: `root`, Pass: `root`) |
| ProxySQL Admin | `localhost:6032` |
| ProxySQL Data | `localhost:6033` |
| Redis | `localhost:6379` |

| Datadog AI Efficiency | `https://app.datadoghq.com/dashboard/q48-mq9-3i7` (Tracks AI token usage, cost estimates, cache hit rate, and tool-call efficiency) |
| Datadog Tool Performance | `https://app.datadoghq.com/dashboard/qwe-2un-us8` (Tracks `mysql-mcp` tool calls, error rates, latency P50/P95/P99, and connection pool metrics) |
| Datadog Infrastructure | `https://app.datadoghq.com/dashboard/hb6-7ex-vq7` (Tracks MySQL Router, ProxySQL, Node.js runtime, HTTP throughput, and InnoDB Cluster health) |
| Datadog Logs | `https://app.datadoghq.com/dashboard/h3a-dp2-4re` (Includes the **MySQL-MCP Audit Log** & **Error Logs** widgets `source:mysql_mcp log_type:mcp_audit`) |
| Datadog MySQL Custom | `https://app.datadoghq.com/dashboard/4w2-tdx-wf7` (InnoDB Cluster, Group Replication queue lag, connections, and host memory treemap) |
| Datadog Redis | `https://app.datadoghq.com/dashboard/khx-zry-d49` (Redis cache hit rate, keyspace hits/misses, latency, and memory usage) |
| Datadog ProxySQL | `https://app.datadoghq.com/dashboard/xij-4r3-br8` (ProxySQL hostgroup/backend health checks, connection pools, and query latency) |
| Datadog Agent Exec | `https://app.datadoghq.com/dashboard/zi7-trq-jia` (Host command execution and interceptor telemetry) |
| Datadog MySQL Overview | `https://app.datadoghq.com/dash/integration/12/mysql---overview` |
| Datadog Local Backups | `../../examples/dashboards/datadog-*.json` and `../../examples/dashboards/lib-agent-exec.json` |
| Datadog Host Map | `https://app.datadoghq.com/infrastructure/map` (filter by your configured `DD_HOSTNAME`) |
| Datadog Containers | `https://app.datadoghq.com/containers` |
| Datadog Live Processes | `https://app.datadoghq.com/process` |

---

## 5. WSL2 Stability (Critical)

This environment runs on **native `docker-ce` inside WSL2 Ubuntu** (no Docker Desktop). WSL2 has a known failure mode where the distro instance is terminated when no Windows-side WSL client sessions are holding it open, which kills Docker and all containers.

### Keepalive Mechanism
A Windows Scheduled Task (`WSL-KeepAlive`) runs at user logon. It executes a dynamically generated `wsl-keepalive.vbs` script (stored under `%LOCALAPPDATA%`), which launches `wsl.exe -d Ubuntu-24.04 --exec sleep infinity` with a hidden window. This holds the distro alive indefinitely.

### Diagnosing Crashes
If containers are cycling (green → red → green repeatedly) or `mysql-router` is stuck in an initialization loop failing to join the cluster:

1. **Check if WSL is rebooting:** `wsl bash -c "journalctl --list-boots"` — multiple short-lived boots = WSL termination issue.
2. **Check for the smoking gun:** `wsl bash -c "dmesg | grep InitTerminateInstanceInternal"` — this message means WSL sent `systemctl poweroff` to the distro.
3. **Check the keepalive task:** `Get-ScheduledTask -TaskName 'WSL-KeepAlive' | Select State` — must be `Running`. (The `recreate-ecosystem.mjs` script auto-registers this on every run).
4. **Check Docker daemon:** `wsl bash -c "systemctl status docker"` — must be `active (running)`.
5. **Check iptables backend:** The kernel (`6.18+`) requires `iptables-nft`. If Docker fails to start, check `/etc/docker/daemon.json` and `update-alternatives --display iptables`.

### Key Config Files
| File | Purpose |
|---|---|
| `%USERPROFILE%\.wslconfig` | WSL2 VM config: memory, swap, `vmIdleTimeout=-1` |
| `/etc/docker/daemon.json` | Docker storage driver, log rotation |
| `/etc/systemd/system/wsl-keepalive.service` | Backup in-distro keepalive (defense-in-depth) |

### Windows Firewall & Prometheus Scraping
When Prometheus runs inside WSL and needs to scrape `mysql-mcp` running on the Windows host, the default WSL virtual network adapter (`192.168.48.1`) often blocks incoming traffic due to the Windows Firewall "Public" profile. `docker-compose.yml` maps `host.docker.internal` via `${WINDOWS_HOST_IP:-host-gateway}` (set `WINDOWS_HOST_IP` in `.env` if your LAN adapter IP is required).

### Datadog Agent Verification

The `datadog-unified` container runs with `pid: host` to enable full host-level system metrics from within the container (hostname configured via `DD_HOSTNAME`, e.g., `mysql-mcp-wsl2`).

```bash
# Verify all system checks are running (cpu, memory, disk, io, load, network, ntp, file_handle, uptime)
docker exec datadog-unified agent status | grep -E '(cpu|memory|disk|io|ntp|file_handle|load|uptime|network) \('

# Verify process agent sees host processes (should show >100)
docker exec datadog-unified agent status | grep "Number of processes"

# Verify container monitoring
docker exec datadog-unified agent status | grep -c 'Instance ID'

# Verify system-probe (eBPF)
docker exec datadog-unified agent status | grep -A 3 'System Probe'
```

> **System metrics on WSL2:** Metrics represent the WSL2 Linux VM (not Windows directly). Since all workloads run inside this VM, these metrics accurately reflect the compute environment.

### MySQL 9.x Observability & Config Flags

- **`--binlog_format=ROW`**: This flag has been fully removed as it is deprecated in MySQL 9.x.
- **Stop Grace Period & Dozzle Persistence**: Database services, proxies (ProxySQL, MySQL Router), Grafana, and telemetry agents use `stop_grace_period: 30s` to ensure state flushes. Lightweight UI utility services (`dozzle`, `adminer`) use `15s`, and `dozzle` mounts persistent `dozzle-data:/data` (preserved across `recreate-ecosystem.mjs` by omitting `-v` on `docker compose down`).
- **ProxySQL Config**: The `proxysql.cnf` volume is mounted as read-only (`:ro`) to prevent the container from overwriting the local file.
- **WSL Scripting**: Startup scripts avoid using blocking `ping` commands to simulate sleep in WSL, using non-blocking `await setTimeout(...)` instead to prevent process hangs.
- **`validate_password` Component**: The `validate_password` component has been REMOVED from `init.sql` because it corrupts the `mysql.user` data dictionary (52 columns vs expected 51), which breaks the MySQL Router 9.7.x bootstrap process. It is no longer installed at startup.
- **`group_replication_ip_allowlist` & `group_seeds`**: The `recreate-ecosystem.mjs` script normalizes `group_replication_group_seeds` to include all cluster nodes and sets `group_replication_ip_allowlist` to `AUTOMATIC` after cluster bootstrap (Phase 6/9).
- **`--relay-log`**: Each MySQL node sets an explicit relay log filename (`--relay-log=mysql-nodeX-relay-bin`) to prevent replication breakage if the container hostname changes during recovery.
- **MySQL Router**: Connection sharing for the read-only bootstrap pool is explicitly enabled (`bootstrap_ro.connection_sharing=1`) to prevent connection exhaustion during concurrent MCP testing.
- **Audit Logging**: The Datadog `MySQL-MCP Audit Log` widget queries `source:mysql_mcp log_type:mcp_audit` (no `@` symbol, as Datadog integration tags are infrastructure tags, not JSON attributes). To log read-scoped tools (like `mysql_read_query`), you must explicitly add `--audit-reads` to the `mysql-mcp` startup arguments.
- **Exporter Audit Log**: The `mysql-mcp-exporter` container reads the IDE's live audit JSONL via `AUDIT_LOG_PATH=/var/log/mysql-mcp/mcp-audit.jsonl` (mounted from `../../logs`). This separates the metrics read path from the exporter's own `--audit-log /var/log/mysql-mcp/exporter-audit.jsonl` write path, and sets `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1` so Prometheus and Datadog Autodiscovery scrapes pass DNS-rebinding `Host` validation.
- **Loki, Alloy & Container Hardening**: `loki` (`grafana/loki:3.7.11`) sets `mem_limit: 512m` + `GOMEMLIMIT=400MiB`; `alloy` (`grafana/alloy:v1.22.0`) tails only `mcp-audit.jsonl` with `tail_from_end = true` + `file_watch` (`1s`–`5s`) over WSL2 `9p`; `grafana` sets `mem_limit: 512m` (`start_period: 120s`); and `datadog-unified` sets `mem_limit: 1536m`, `DD_EXTRA_PERFORMANCE_METRICS=false`, and `DD_CONTAINER_EXCLUDE=name:^mj-.*`.
