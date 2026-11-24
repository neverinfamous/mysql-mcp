# 📊 Observability Configuration

This directory contains the configuration files and JSON backups for the local testing ecosystem's observability stack. 

> [!IMPORTANT]
> **Dashboard File Placements**
> For automated provisioning to work correctly, dashboards must be placed in their respective locations:
> - **Datadog Dashboards** (`datadog-*.json`): Stored centrally in `../../dashboards/` (`examples/dashboards/`). These are not automatically loaded by a container; they serve as templates/backups synced manually or via the `pup` CLI.
> - **Grafana Dashboards** (`grafana-*.json`): MUST be placed in `config/grafana/dashboards/`. The Grafana container automatically provisions any JSON files found in that subdirectory on startup.

## Available Dashboards

### Datadog (`../../dashboards/` and `config/`)
- `datadog-ai-efficiency.json`: Deep AI efficiency metrics (tokens, cost, tool usage).
- `datadog-tool-performance.json`: Core Tool Performance metrics (latencies, cache hits, connection pools, and errors).
- `datadog-infrastructure.json`: Infrastructure telemetry (MySQL Router, ProxySQL, Node.js runtime, and InnoDB Cluster health).
- `datadog-mysql.json`: MySQL cluster health, queries, and replication status.
- `datadog-redis.json`: Redis rate-limiting, cache hits, memory usage, and command rates.
- `datadog-logs.json`: Aggregates live MySQL-MCP audit/error logs (`source:mysql_mcp log_type:mcp_audit`) and container log streams.
- `lib-agent-exec.json`: Observability for Antigravity's agent execution wrapper (lib-agent-exec).
- `datadog-dashboard.json`: ProxySQL overview dashboard metrics.

### Grafana (`config/grafana/dashboards/`)
- `grafana-ai-dashboard.json`: Local Grafana equivalent of the AI dashboard (`MySQL-MCP AI Efficiency`).
- `grafana-dashboard.json`: Local Grafana equivalent of the core metrics dashboard (`MySQL-MCP Token & Tool Metrics`).
- `grafana-logs.json`: Grafana Alloy/Loki log aggregation view (`MySQL-MCP Logs (Loki)`).

## Integration Configs
The `datadog-integration-configs/` folder contains host system check defaults plus `mysql.d`, `mysql_mcp_logs.d`, `tcp_check.d`, `container.d`, and `docker.d` (containerized services like MySQL, ProxySQL, Redis, MySQL Router, and `mysql-mcp-exporter` use Docker Autodiscovery labels in `docker-compose.yml`).
