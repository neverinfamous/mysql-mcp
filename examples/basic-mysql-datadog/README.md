# Basic MySQL + Datadog Template

> **Value Proposition**
> Deploy MySQL and Datadog instantly. Get full observability out of the box with zero configuration.

This is a lightweight infrastructure template for running a simple MySQL 26.10 database. It includes full Datadog observability (Metrics, Logs, APM, System Probes) for the `mysql-mcp` server.

## Automate Your Telemetry
- **Zero-config Telemetry:** The Datadog Agent (`gcr.io/datadoghq/agent:7.86.1`) automatically discovers MySQL (`mysql:26.10.0`) and scrapes the bundled `mysql-mcp-exporter:1.0.0` sidecar (`:3000/metrics`, `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1`).
- **Lightweight:** Runs MySQL, `mysql-mcp-exporter`, and the Datadog Agent with unified service tags and OpenMetrics scraping pre-wired.

## Launch in Seconds

1. **Configure Environment:**
   Copy the example environment file and insert your Datadog API key.
   ```bash
   cp .env.example .env
   # Edit .env and set your DD_API_KEY
   ```

2. **Start the Infrastructure:**
   ```bash
   docker compose up -d
   ```

3. **Verify Health:**
   Wait a few seconds, then ensure the containers are running and healthy:
   ```bash
   docker ps
   ```

## Connecting with `mysql-mcp`

Once the database is running, connect the `mysql-mcp` server and point `--audit-log` to `./logs/mcp-audit.jsonl` (mounted by `mysql-mcp-exporter` as `AUDIT_LOG_PATH=/var/log/mysql-mcp/mcp-audit.jsonl`):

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
        "MYSQL_PORT": "3316",
        "MYSQL_USER": "root",
        "MYSQL_PASSWORD": "mysqlmcp",
        "MYSQL_DATABASE": "testdb",
        "MYSQLSH_PORT": "3316"
      }
    }
  }
}
```

## Datadog Dashboards

Once data is flowing, you can monitor your database using the pre-configured custom dashboards included in this repository.

See the [Dashboards Documentation](../dashboards/README.md) to import the custom **MySQL Cluster Telemetry**, **Token & Tool Metrics**, and **AI Efficiency** dashboards into your Datadog account.

You can also use the native Datadog integrations:
- [MySQL Integration Overview](https://app.datadoghq.com/dash/integration/12/mysql---overview)
- [Docker Containers](https://app.datadoghq.com/containers)
