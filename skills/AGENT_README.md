# MySQL MCP Agent Skills

This directory contains AI agent skills that enforce enterprise practices, safety rules, and usage patterns when interacting with the `mysql-mcp` server.

## Installation

`mysql-mcp` natively serves these bundled skills over MCP (SEP-2640 `skills/list`, `skills/get`, and `skill://*` resources) via `SkillCatalog.attach(server)`. To also equip local agent directories directly, copy the contents of this folder into your agent's skills directory.

For example, if you are using Antigravity, Cursor, Claude Desktop, or another agent framework:

```bash
# Copy the skills to your agent's skill directory (Bash)
cp -r skills/mysql <your-agent-skills-directory>/
cp -r skills/mysql-router <your-agent-skills-directory>/
cp -r skills/mysqlsh <your-agent-skills-directory>/
cp -r skills/proxysql <your-agent-skills-directory>/
cp -r skills/mysql-mcp <your-agent-skills-directory>/
cp -r skills/mysql-mcp-infrastructure <your-agent-skills-directory>/
cp -r skills/datadog <your-agent-skills-directory>/
cp -r skills/opentelemetry <your-agent-skills-directory>/
```

```powershell
# Copy the skills to your agent's skill directory (PowerShell/CMD)
Copy-Item -Recurse skills/mysql <your-agent-skills-directory>/
Copy-Item -Recurse skills/mysql-router <your-agent-skills-directory>/
Copy-Item -Recurse skills/mysqlsh <your-agent-skills-directory>/
Copy-Item -Recurse skills/proxysql <your-agent-skills-directory>/
Copy-Item -Recurse skills/mysql-mcp <your-agent-skills-directory>/
Copy-Item -Recurse skills/mysql-mcp-infrastructure <your-agent-skills-directory>/
Copy-Item -Recurse skills/datadog <your-agent-skills-directory>/
Copy-Item -Recurse skills/opentelemetry <your-agent-skills-directory>/
```

## Available Skills

- **`mysql`**: Enforces enterprise production rules for MySQL (`8.4`/`9.7 LTS`/`26.10+`) and MariaDB (`11.8 LTS`/`12.x`), including `mysql2 >= 3.26.1` parameterization, pooling, online DDL, `utf8mb4`, TLS 1.3, and engine-specific JSON/`VECTOR` usage.
- **`mysql-router`**: Production standards for MySQL Router (`26.10.0.1+`) HA routing, transparent `6450` R/W splitting, Routing Guidelines, connection sharing, REST API, and TLS hot-reload.
- **`mysqlsh`**: Production standards for MySQL Shell (`26.10.0+`) AdminAPI (`routingGuidelines`, read replicas), parallel dump/load utilities, and `util.checkForServerUpgrade`.
- **`proxysql`**: Production standards for ProxySQL (`3.0.13` Stable) MySQL/PostgreSQL multiplexing, query routing, caching, HTTPS/mTLS REST & Prometheus, and firewalling.
- **`mysql-mcp`**: Provides guidelines and instruction pointers for utilizing the `mysql-mcp` server, optimizing token usage with Code Mode, and tool filtering.
- **`mysql-mcp-infrastructure`**: Guide for orchestrating, recreating, and verifying the local database test ecosystems and examples (e.g. running the test-server cluster or basic/enterprise examples).
- **`datadog`**: Observability standards for Datadog monitoring, `pup` CLI (`v3.0.1+`) workflows, OpenMetrics v2 scraping, and dashboards (stripped of upstream dev/eval artifacts).
- **`opentelemetry`**: Observability standards for OpenTelemetry (JS SDK `3.0` / `0.302+`, `gen_ai.*`/`mcp.*` + `params._meta`, native Cloudflare Workers OTel), Prometheus `/metrics` hygiene, and structured logging.

> **Maintenance Note**: `datadog/SKILL.md` is repo-owned (`mysql-mcp`); the remaining skills and `datadog` sub-skills are synchronized from the upstream workspace skill catalog and kept path-neutral for public distribution.
