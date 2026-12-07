# Infrastructure Automation Scripts

**🤖 AGENT OPTIMIZED README**

This directory contains the Node.js automation scripts for managing the unified database ecosystem.

## Execution Rules
- **[CRITICAL]** All `.mjs` scripts in this directory **MUST** be executed natively on the Windows host using `node <script_name>.mjs`. 
- **[NEVER]** run these scripts from inside the WSL container (`wsl bash -c "node ..."`) because they rely on native Windows `wsl.exe` calls to orchestrate Docker containers correctly across the OS boundary.

## Scripts Overview

### Lifecycle & Management
- `recreate-ecosystem.mjs`: Enhanced 9-phase lifecycle runner with dynamic container discovery, orphan container detection + retry, external `unified-database-ecosystem-net` peer detach/reattach, `docker compose down --remove-orphans` (omitting `-v` so persistent `dozzle-data:/data` survives while transient MySQL `*-data-v4` and `prometheus_data` volumes are purged), `group_seeds` normalization + `ip_allowlist='AUTOMATIC'` (Phase 6/9), async replica bootstrap (Phase 7/9), per-phase timing, and `reset-database.mjs` seeding. **This is the single lifecycle management script.**
- `check-status.mjs` (`check-status-sections.mjs`): Comprehensive 9-section ecosystem validator covering: (1) container health, (2) InnoDB Cluster quorum + Section 2.5 async replica replication state, (3) MySQL Shell metadata, (4) Router R/W + R/O + REST API, ProxySQL backends + data port, Redis `SET`/`GET` cycle, (5) Prometheus health + scrape targets, Grafana, Loki label indexing, Grafana Alloy HTTP status, (6) Datadog Docker health + per-integration check status, (7) `mysql-mcp-exporter` `/metrics` endpoint, (8) test database integrity (table presence + row counts), and (9) final readiness gate. Exits non-zero if any hard check fails and flags `super_read_only` locks so `heal-primary.mjs` can be run.
- `reset-database.mjs`: Drops and recreates the `testdb` for E2E testing on `mysql-node1`. Catches `super_read_only` locks and aborts.
- `heal-primary.mjs` & `toggle-super-read.mjs`: `heal-primary.mjs` un-sticks the primary node from `super_read_only=1` by cycling the primary election through a secondary node via `mysqlsh`; `toggle-super-read.mjs` toggles `super_read_only` for fault-injection testing.
- `mysql-router-telemetry.mjs`: Runs inside `mysql-router-telemetry` (`oven/bun:1.4.5-alpine`), polling the MySQL Router REST API (`:8443`) and exporting OTLP metrics to `datadog-unified:4318`.
- `backup-dashboards.mjs` & `upload-dashboards.mjs`: Sync Datadog dashboard JSON backups via `pup`.

### Cluster Auto-Recovery
- **`cluster-healer`**: This is a Docker sidecar service (not a manual script) that runs continuously alongside the cluster. It polls all nodes every 30 seconds, automatically reboots the cluster from complete outages, and restarts group replication on individual disconnected nodes.

### WSL Stability
- `wsl-keepalive.vbs`: A Windows Scheduled Task is automatically set up by `recreate-ecosystem.mjs` (via `utils.mjs`) to run an invisible VBS script that prevents the background WSL distro from being terminated by Windows power management (which would otherwise crash the Docker daemon).
