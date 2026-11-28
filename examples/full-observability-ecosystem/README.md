# Full Observability Ecosystem Template

> **Value Proposition**
> Deploy a complete telemetry stack instantly. Gain total visibility into your HA MySQL cluster.

This template provides a full Enterprise HA MySQL cluster (3 nodes). It includes MySQL Router, ProxySQL, an open-source telemetry stack, and Datadog integrations.

## Comprehensive Architecture

- **3x MySQL 26.10 Nodes + Async Replica + `cluster-healer` (`mysql:26.10.0`):** Group Replication (InnoDB Cluster) with automatic outage recovery and an async read replica (`:3310`).
- **MySQL Router (`community-router:26.10.0`) & Telemetry Sidecar (`oven/bun:1.4.5-alpine`):** Routes traffic (`6446`/`6447`/`6448`) while `mysql-router-telemetry` polls Router REST (`:8443`) and pushes OTLP metrics to `:4318`.
- **ProxySQL (`proxysql/proxysql:3.0.13`):** Connection pooling and query routing/caching (`6032`/`6033`).
- **Redis (`redis:8.12.0`):** Distributed rate-limiting (`6379`).
- **`mysql-mcp-exporter` (`:3000`):** Dedicated Prometheus/OpenMetrics exporter reading `../../logs/mcp-audit.jsonl` via `AUDIT_LOG_PATH` (with `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1`).
- **Prometheus (`prom/prometheus:v3.16.0`) & Grafana (`grafana/grafana:13.3.2`):** Metrics collection (`:9090`) and auto-provisioned dashboards (`:3001`, `mem_limit: 512m`).
- **Loki (`grafana/loki:3.7.11`, `512m` / `GOMEMLIMIT=400MiB`) & Grafana Alloy (`grafana/alloy:v1.22.0`):** Scrapes and aggregates `mcp-audit.jsonl` (`tail_from_end = true`, `file_watch` `1s`–`5s`) into Loki (`:3100`).
- **Dozzle (`amir20/dozzle:v11.5.0`, `dozzle-data:/data`) & Adminer (`adminer:6.3.1`):** Container log viewer (`:8080`) with persistent user/auth volume and database UI (`:8081`).
- **Datadog Agent (`gcr.io/datadoghq/agent:7.86.0`):** Docker Autodiscovery + eBPF system-probe + OTLP (`:4318`).

## Launch in Seconds

1. **Configure Environment:**
   Copy the example environment file and insert your Datadog API key (if using Datadog).
   ```bash
   cp .env.example .env
   # Edit .env and set your DD_API_KEY
   ```

2. **Start the Infrastructure:**
   ```bash
   docker compose up -d
   ```

3. **Automatic Cluster Bootstrap:**
   Once `mysql-node1`–`mysql-node3` are healthy, the internal `cluster-healer` sidecar automatically bootstraps Group Replication across all 3 nodes (`docker logs -f cluster-healer` to watch progress).

## Access Observability Tools

Once running, access the tools via your browser:

- **Grafana**: [http://localhost:3001](http://localhost:3001) (Login: `admin` / `admin`)
  - Pre-loaded with `MySQL-MCP Token & Tool Metrics`, `MySQL-MCP AI Efficiency`, and `MySQL-MCP Logs (Loki)` dashboards.
- **Prometheus**: [http://localhost:9090](http://localhost:9090)
- **Dozzle** (Container Logs): [http://localhost:8080](http://localhost:8080)
- **Adminer** (DB UI): [http://localhost:8081](http://localhost:8081)
  - Server: `mysql-node1`
  - User: `root`
  - Password: `root`

## Connect to the Stack

Connect to this stack using ProxySQL on port `6033`. Point `--audit-log` to `./logs/mcp-audit.jsonl` (from the repository root, matching the `../../logs:/var/log/mysql-mcp` mount in `docker-compose.yml`):

```json
{
  "mcpServers": {
    "mysql": {
      "command": "npx",
      "args": [
        "-y",
        "@neverinfamous/mysql-mcp",
        "--audit-log",
        "./logs/mcp-audit.jsonl",
        "--audit-reads"
      ],
      "env": {
        "MYSQL_HOST": "127.0.0.1",
        "MYSQL_PORT": "6033",
        "MYSQL_USER": "cluster_admin",
        "MYSQL_PASSWORD": "cluster_admin",
        "MYSQL_DATABASE": "testdb",
        "MYSQLSH_PORT": "3307"
      }
    }
  }
}
```

## Learn More

For deep dives into the telemetry architecture, dashboard insights, and the rationale behind this setup, check out the official `mysql-mcp` wiki:
- [Observability & Telemetry](https://github.com/neverinfamous/mysql-mcp/wiki/Observability)
- [Test Ecosystem Blueprint](https://github.com/neverinfamous/mysql-mcp/wiki/Test-Ecosystem)
