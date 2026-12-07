# Unified Database Ecosystem

_Updated: November 2026_

This directory contains the unified `docker-compose.yml` for the entire database, routing, and monitoring stack used in this project. It fully replaces all previously fragmented setups.

## 1. Quick Start

To spin up the entire ecosystem from scratch (teardown + start + cluster bootstrap + seed):

```powershell
cd test-server/infrastructure
node scripts/recreate-ecosystem.mjs
```

If the cluster already exists and you just need to restart containers:

```powershell
docker compose up -d
```

## 2. Container Registry & Ports

| Component | Container Name | Exposes / Ports | Image |
|---|---|---|---|
| **MySQL Node 1 (Primary)** | `mysql-node1` | `3307` | `mysql:26.10.0` |
| **MySQL Node 2 (Replica)** | `mysql-node2` | `3308` | `mysql:26.10.0` |
| **MySQL Node 3 (Replica)** | `mysql-node3` | `3309` | `mysql:26.10.0` |
| **MySQL Async Replica (R/O)** | `mysql-async-replica` | `3310` | `mysql:26.10.0` |
| **Cluster Healer** | `cluster-healer` | Internal sidecar | `mysql:26.10.0` |
| **MySQL Router** | `mysql-router` | `6446` (RW), `6447` (RO), `6448` (XRO), `8443` | `container-registry.oracle.com/mysql/community-router:26.10.0` |
| **ProxySQL** | `proxysql` | `6032` (Admin), `6033` (Data) | `proxysql/proxysql:3.0.13` |
| **Redis** | `redis-server` | `6379` | `redis:8.12.0` |
| **Dozzle (Log Viewer)** | `dozzle` | `http://localhost:8080/` (`dozzle-data:/data`) | `amir20/dozzle:v11.6.0` |
| **Adminer (DB UI)** | `adminer` | `http://localhost:8081/` (System: `MySQL`, Server: `mysql-node1`, User: `root`, Pass: `root`) | `adminer:6.3.1` |
| **Prometheus** | `prometheus` | `9090` | `prom/prometheus:v3.16.0` |
| **MySQL MCP Exporter** | `mysql-mcp-exporter` | `3000` | `mysql-mcp-exporter:1.0.0` (`../..`) |
| **MySQL Router Telemetry** | `mysql-router-telemetry` | OTLP -> `:4318` (network-internal) | `oven/bun:1.4.5-alpine` |
| **Loki** | `loki` | `3100` | `grafana/loki:3.7.11` |
| **Grafana Alloy** | `alloy` | `12345` (internal HTTP) | `grafana/alloy:v1.22.0` |
| **Grafana** | `grafana` | `3001` | `grafana/grafana:13.3.2` |
| **Datadog Agent** | `datadog-unified`| `8125/udp, 4318` | `gcr.io/datadoghq/agent:7.86.0` |

> **Version Pinning:** All images use explicit version tags defined in [`docker-compose.yml`](docker-compose.yml). See that file for current versions.
> **Resilience:** All containers are configured with `restart: unless-stopped` to gracefully survive host laptop reboots without manual intervention.

- **Datadog Dashboards**: Portable JSON templates for AI Efficiency, Tool Performance, Infrastructure, Logs, MySQL, Redis, ProxySQL, and Agent Execution are stored in [`../../examples/dashboards/`](../../examples/dashboards/) (plus [Host Map](https://app.datadoghq.com/infrastructure/map)).
  *(Note: Backups of custom Datadog dashboards like AI Efficiency (AI token usage & cost), Tool Performance (calls, errors, latency, and connection pool), Infrastructure (Router/ProxySQL/Node.js), and Logs (MySQL-MCP Audit & Error Logs) are stored as JSON files in `../../examples/dashboards/`. When syncing with `pup`, fields like `anomaly_detection` and `legend` are normalized).*
- **Grafana Dashboards**: Access the **MySQL-MCP Logs (Loki)** dashboard via Grafana at `http://localhost:3001` (`mem_limit: 512m`) to view `mcp-audit.jsonl` logs aggregated by **Grafana Alloy** (`tail_from_end = true` + `file_watch` `1s`–`5s` over WSL2 `9p`, pushing to **Loki** `512m` / `GOMEMLIMIT=400MiB`; `agent-issues.jsonl` and `mcp-audit.jsonl` are ingested by Datadog via `mysql_mcp_logs.d`, and `mysql-mcp-exporter` sets `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1`).

## 3. Datadog Agent

The `datadog-unified` container runs with `pid: host` and eBPF system-probe to provide full observability:

- **Host system metrics**: CPU, memory, disk, I/O, load, network, NTP, file handles, uptime
- **Container monitoring**: All Docker container metrics via socket + Autodiscovery
- **Database integrations**: MySQL (InnoDB Cluster), Redis, ProxySQL
- **Process collection**: Live Processes with host PID namespace
- **Network Performance Monitoring**: eBPF-based TCP/UDP connection tracking
- **APM tracing**: Enabled for application containers (set `DD_AGENT_HOST=datadog-unified`)

Hostname: configured via `DD_HOSTNAME` (e.g., `mysql-mcp-wsl2`)

## 4. Automation Scripts

All scripts are located in the `scripts/` directory and can be executed natively with `node`.

- `recreate-ecosystem.mjs`: Single self-contained script that automates the entire lifecycle: dynamic container discovery, orphaned container cleanup, teardown (omitting `-v` on `docker compose down` so `dozzle-data:/data` persists), startup, InnoDB Cluster bootstrap (with retry/healing), async replica setup, and database seeding.
- `check-status.mjs`: Dynamically discovers containers from `docker-compose.yml` and validates their health across 9 sections, including InnoDB Cluster quorum, async replica, Router/ProxySQL/Redis, Prometheus/Grafana/Loki/Alloy, Datadog checks, `mysql-mcp-exporter`, and `testdb` integrity.
- `reset-database.mjs`: Drops and recreates the `testdb` for E2E testing on `mysql-node1`. Catches `super_read_only` locks and aborts.
- `heal-primary.mjs`: Un-sticks the primary node from a `super_read_only` lock by cycling the cluster primary election. Run this if `reset-database.mjs` or `check-status.mjs` flags a read-only lock.

## 5. Disaster Recovery & Volumes

Database and monitoring services use named volumes (`mysql-node1-data-v4`, `mysql-node2-data-v4`, `mysql-node3-data-v4`, `mysql-async-replica-data-v4`, `prometheus_data`, and `dozzle-data:/data` — `recreate-ecosystem.mjs` preserves `dozzle-data` across recreations while purging transient MySQL and Prometheus volumes).

**MySQL Shell Scratch Mount (`/workspace/scratch`)**: `mysql-node1`..`mysql-node3` bind-mount `${MYSQLSH_SCRATCH_HOST_DIR:-/tmp/mysql-mcp-scratch}:/workspace/scratch` so containerized `mysqlsh` export/import/dump/load tools can access temporary files outside the repository. Set `MYSQLSH_SCRATCH_HOST_DIR` (WSL2/POSIX host path in gitignored `.env`) to the same directory configured in `MYSQLSH_SCRATCH_DIR` and `ALLOWED_IO_ROOTS` on the MCP server.

**Auto-Healing Host Crashes**: The InnoDB cluster will not naturally reboot after a hard host crash (e.g. power loss or Windows/Docker crash) to prevent split-brain. However, a lightweight `cluster-healer` sidecar container runs continuously to detect total cluster outages and automatically executes `dba.rebootClusterFromCompleteOutage('mcpCluster')` and `STOP/START GROUP_REPLICATION` via `mysqlsh` to rebuild the cluster quorum. You do not need to intervene.

To perform a complete factory wipe of the entire data tier and automatically bootstrap the cluster:

```powershell
node scripts/recreate-ecosystem.mjs
```

## 6. Configurations

All config files are mounted directly from the `config/` directory:
- `config/mysql/`: Contains `init.sql` which bootstraps initial users (the `validate_password` component was removed to preserve router bootstrap integrity).
- `config/proxysql/`: `proxysql.cnf`
- `config/prometheus/`: `prometheus.yml`
- `config/grafana/`: Dashboards and provisioning files.
- `config/datadog-integration-configs/`: Legacy file-based integration configs for database checks (All databases now primarily use Docker Autodiscovery labels in `docker-compose.yml`) plus host system check defaults (cpu, memory, disk, io, load, network, ntp, file_handle, uptime).
- `config/mysql-router/`: Initializes the router with `bootstrap_ro.connection_sharing=1` to prevent connection exhaustion during high-concurrency testing.

## 7. Troubleshooting: WSL Background Termination
If you notice that `mysql-router` is stuck in a crash loop or containers keep restarting:
1. **The Cause**: Windows Subsystem for Linux (WSL) will automatically suspend and terminate background distributions if there is no active Windows session holding it open. This kills the Docker daemon mid-flight and corrupts the InnoDB cluster state.
2. **The Fix**: The `recreate-ecosystem.mjs` script automatically registers the WSL keepalive task natively on every run. You do not need to run a standalone PowerShell script.
3. **Recovery**: After ensuring the `WSL-KeepAlive` task is "Running" in Task Scheduler, you MUST fully rebuild the corrupted cluster by running `node scripts/recreate-ecosystem.mjs` again.
