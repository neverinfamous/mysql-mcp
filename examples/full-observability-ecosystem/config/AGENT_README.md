# 📊 Observability Configuration

This directory contains the configuration files and JSON backups for the local testing ecosystem's observability stack. 

> [!IMPORTANT]
> **Dashboard File Placements**
> For automated provisioning to work correctly, dashboards must be placed in their respective locations:
> - **Datadog Dashboards** (`datadog-*.json`): Stored centrally in `../../dashboards/` (`examples/dashboards/`). These are not automatically loaded by a container; they serve as templates/backups synced manually or via the `pup` CLI.
> - **Grafana Dashboards** (`grafana-*.json`): MUST be placed in `config/grafana/dashboards/`. The Grafana container automatically provisions any JSON files found in that subdirectory on startup.

## Available Dashboards

### Datadog (`../../dashboards/`)
- `datadog-ai-efficiency.json`: Deep AI efficiency metrics (tokens, tool usage) and database insights.
- `datadog-tool-performance.json`: Tool usage and latency metrics.
- `datadog-infrastructure.json`: Infrastructure telemetry, including the live **MySQL-MCP Audit Log** stream.
- `datadog-mysql.json`: MySQL cluster health, queries, and replication status.
- `datadog-redis.json`: Redis rate-limiting, cache hits, memory usage, and command rates.
- `datadog-logs.json`: Aggregates live MySQL-MCP audit logs and general container streams.
- `lib-agent-exec.json`: Observability for Antigravity's agent execution wrapper (lib-agent-exec).
- `datadog-dashboard.json`: General dashboard metrics.

### Grafana (`config/grafana/dashboards/`)
- `grafana-ai-dashboard.json`: Local Grafana equivalent of the AI dashboard (`MySQL-MCP AI Efficiency`).
- `grafana-dashboard.json`: Local Grafana equivalent of the core metrics dashboard (`MySQL-MCP Token & Tool Metrics`).
- `grafana-logs.json`: Grafana Alloy/Loki log aggregation view (`MySQL-MCP Logs (Loki)`).

## Integration Configs
The `datadog-integration-configs/` folder contains host system check defaults plus `mysql.d`, `mysql_mcp_logs.d`, `openmetrics.d`, `tcp_check.d`, `container.d`, and `docker.d` (containerized services like MySQL, ProxySQL, Redis, MySQL Router, and `mysql-mcp-exporter` use Docker Autodiscovery labels in `docker-compose.yml`).
