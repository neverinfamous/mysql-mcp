---
name: mysql-mcp-infrastructure
disable-model-invocation: true
metadata:
  version: "1.2.1"
  tags: "agent-skill"
description: |
  Master guide for orchestrating, recreating, and verifying the local database test ecosystems, observability Compose templates, and examples in the mysql-mcp repository.
  Use when setting up local test infrastructure, spinning up `examples/`, validating Compose healthchecks/Alloy/Datadog parity, or troubleshooting database clusters.
  Do NOT use for Datadog pup telemetry queries or dashboard management (use `datadog`), OpenTelemetry span/metric instrumentation (use `opentelemetry`), general mysql-mcp tool/Code Mode workflows (use `mysql-mcp`), generic Dockerfile/Compose authoring (use `docker`), or plain MySQL SQL queries (use `mysql`).
---

# MySQL MCP Infrastructure & Examples Guide

The `mysql-mcp` repository contains complex, multi-node database ecosystems for both advanced E2E testing and user examples. When an AI agent is asked to orchestrate, set up, or troubleshoot these environments, they **MUST** follow these specific procedures.

## 1. Core Test Ecosystem (`test-server`)

The core test ecosystem provides a unified database and observability testbed. It includes a 3-node InnoDB cluster, an async read replica, a `cluster-healer` sidecar, MySQL Router, ProxySQL, Redis, and a full observability stack (Datadog, Prometheus, Grafana, Loki, Grafana Alloy, Dozzle, Adminer).

**To Recreate the Ecosystem:**
If the test infrastructure breaks, has port conflicts, or needs to be completely wiped and re-created:

> **⚠️ SAFETY GATE**: This script **permanently destroys all containers and transient database/metrics volumes** in the test ecosystem (preserving only `dozzle-data:/data` by omitting `-v` on `docker compose down`). You MUST obtain explicit user confirmation (e.g., "yes, destroy everything") before running this command. Never infer intent.

```pwsh
# Run from repo root (PowerShell, cmd, or bash)
node test-server/infrastructure/scripts/recreate-ecosystem.mjs
```
> **Note:** This tears down the containers, purges transient MySQL/Prometheus volumes while preserving `dozzle-data`, initializes the InnoDB cluster, joins secondary nodes and the async replica, and runs the `reset-database.mjs` seed script. Verify health afterward with `node test-server/infrastructure/scripts/check-status.mjs`.

**To Re-seed Data (Without Teardown):**
If the cluster is healthy but the data is dirty:
```bash
node test-server/infrastructure/scripts/reset-database.mjs
```

**To Recover a Broken Cluster (Quorum Loss):**
If the InnoDB cluster loses quorum or the primary is stuck in `super_read_only` mode:
```bash
node test-server/infrastructure/scripts/heal-primary.mjs
```

## 2. Setting Up Examples

The repository provides standalone example stacks. Always copy the `.env.example` to `.env` before bringing up the stacks.

### Basic MySQL + Datadog Example
Located in `examples/basic-mysql-datadog`. This is a lightweight stack demonstrating Datadog observability.
```bash
cd examples/basic-mysql-datadog
cp .env.example .env
# Edit .env with your DD_API_KEY
docker compose up -d
```

### Enterprise HA MySQL Example
Located in `examples/enterprise-ha-mysql`. This is a heavy stack demonstrating a fully configured InnoDB Cluster with ProxySQL.
```bash
cd examples/enterprise-ha-mysql
cp .env.example .env
docker compose up -d
# Wait for containers to be healthy, then run the initialization script:
bash init-cluster.sh
```

### Full Observability Ecosystem
Located in `examples/full-observability-ecosystem`. This represents the complete enterprise architecture including Prometheus, Grafana, Loki, Grafana Alloy, Dozzle, Adminer, and an automatic `cluster-healer` sidecar.
```bash
cd examples/full-observability-ecosystem
cp .env.example .env
docker compose up -d
# The internal cluster-healer sidecar automatically bootstraps Group Replication once mysql-node1 is healthy
```

## 3. Infrastructure Audit Rules

When generating, modifying, or troubleshooting Docker Compose files or orchestration scripts, adhere to these rigorous standards:

- **Healthchecks**: Every database-tier service (MySQL, ProxySQL, etc.) MUST have a defined healthcheck. The startup dependency chain MUST enforce health wait states (e.g., ProxySQL depends on MySQL router `condition: service_healthy`).
- **Restart Policies**: All services must have `restart: unless-stopped`.
- **Resource Limits**: Always define a `mem_limit`. Ensure MySQL nodes have sufficient container headroom above their configured `innodb_buffer_pool_size`.
- **Logging**: Enforce the `json-file` driver with rotation (`max-size`, `max-file`).
- **Observability Constraints**:
  - Enforce `AUDIT_LOG_PATH=/var/log/mysql-mcp/mcp-audit.jsonl` (separate from exporter `--audit-log /var/log/mysql-mcp/exporter-audit.jsonl`) and `--audit-reads` for audit-metrics parity.
  - Configure `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1` and `MCP_ALLOW_UNAUTHENTICATED_HTTP=1` on `mysql-mcp-exporter`, target the stable service-name OpenMetrics endpoint (`http://mysql-mcp-exporter:3000/metrics`, never `%%host%%`), set `timeout: 10`, and include `["mysql_mcp*", "gen_ai*", "nodejs*"]` in Datadog AD `metrics` globs.
  - Database-tier proxies (`mysql-router`, `proxysql`) and Grafana/Loki/Alloy MUST use `stop_grace_period: 30s` (`15s` for stateless Dozzle/Adminer); `grafana` requires `mem_limit: 512m` (with `start_period: 120s`), and Loki `3.7+` requires `mem_limit: 512m`, `GOMEMLIMIT=400MiB`, and `healthcheck: { disable: true }` (distroless). Current pinned baseline: `mysql:26.10.0`, `community-router:26.10.0`, `proxysql:3.0.13`, `adminer:6.3.2`, `grafana:13.4.0`, `loki:3.7.11`, `agent:7.86.1`, `dozzle:v11.6.1`, `redis:8.12.2`, `prometheus:v3.16.0`, `alloy:v1.22.1`, `oven/bun:1.4.5-alpine`.
  - On WSL2 `9p` bind mounts, Grafana Alloy `loki.source.file` MUST scope strictly to `mcp-audit.jsonl` (no `*` wildcards) with `sync_period = "10s"`, `tail_from_end = true`, and `file_watch { min_poll_frequency = "1s" max_poll_frequency = "5s" }`.
  - Datadog Agent MUST set `DD_EXTRA_PERFORMANCE_METRICS=false`, `mem_limit: 1536m`, `pid: host`, `cgroup: host` (never `cgroupns_mode: host`), and anchored `DD_CONTAINER_EXCLUDE` to isolate co-located satellite stacks.
  - **Duplicate Autodiscovery**: STRICTLY FORBIDDEN to mix static `conf.d/<check>.d/conf.yaml` configurations with Docker Compose `com.datadoghq.ad.*` labels for the same check. Use labels exclusively for containerized services.
- **WSL Context**: 
  - Scripts executed within WSL MUST use dynamic discovery (e.g., `docker compose config --services`) and MUST use `docker exec` (no host binary coupling).
  - Datadog Agent containers running in WSL MUST include `pid: host` for accurate process collection. Compose v5+ rejects `cgroupns_mode: host`; use `cgroup: host` in Compose YAML or set `"default-cgroupns-mode": "host"` in `/etc/docker/daemon.json` instead.
  - All `reported_hostname` values for Datadog containers and AD labels use `${DD_HOSTNAME:-mysql-mcp-wsl2}` (or `${DD_HOSTNAME:-project-wsl2}`) rather than hardcoded strings so custom `.env` hostnames stay unified, while public wiki examples use neutral placeholders (`mysql-mcp-host`) and link `examples/dashboards/*.json` (zero personal Datadog dashboard IDs or outdated PNG screenshots).
  - Keep public wiki pages (`Observability`, `Audit-Trail`, `Test-Ecosystem`, `Configuration`, `HTTP-Transport`, `Resources`) synchronized with source metrics, 15-field `AuditEntry`, 8 DDL snapshot tools, and `examples/`.
- **Strict Tags**: All images must use explicit version tags. Never use `latest`.
- **Exit Codes**: Orchestration scripts must explicitly `process.exit(1)` on failure to break CI/CD pipelines immediately.

## 4. Closed-Loop Self-Improvement

1. **Reflect on Friction**: Record any Compose startup race, healthcheck failure, Alloy/Loki `9p` log-tailing stall, or `examples/` drift discovered during infrastructure runs.
2. **Heal Configs/Scripts First, Then Refine Skill**: Fix `docker-compose.yml`, `config/`, or `test-server/infrastructure/scripts/` first; obtain explicit user confirmation before editing this `SKILL.md` (`< 500` lines, keeping all content strictly path-neutral).
3. **Maintain Connected Docs**: Keep `test-server/infrastructure/AGENT_README.md`, `examples/*/README.md`, and repository wiki pages (`Observability`, `Audit-Trail`, `Test-Ecosystem`, `Configuration`, `HTTP-Transport`, `Resources`) synchronized.

## 5. Related Skills

- **`mysql-mcp`** & **`mysql`**: Core `mysql-mcp` server workflows, Code Mode (`mysql_execute_code`), and production SQL/schema rules.
- **`datadog`** & **`opentelemetry`**: OpenMetrics v2 scraping, `pup` CLI telemetry checks, OTLP `:4318` sidecar semantics, and Datadog container hardening.
- **`mysql-router`**, **`mysqlsh`**, & **`proxysql`**: InnoDB Cluster AdminAPI (`cluster-healer`), Router REST `:8443` / `connection_sharing`, and ProxySQL `:6032`/`:6033` read-only config mounts.
- **`docker`** & **`wsl`**: Compose v5 schema compliance (`cgroup: host`), BuildKit builds, and WSL2 `9p`/loopback networking.
