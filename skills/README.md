# mysql-mcp Agent Skills

This directory contains AI agent skills (`agentskills.io`) for operating `mysql-mcp` and its MySQL ecosystem safely. The files are distributed with the npm package and Docker image, and `mysql-mcp` serves them read-only over the MCP skills protocol (SEP-2640): clients can call `skills/list` / `skills/get` or read `skill://<name>/SKILL.md` resources (for example `skill://mysql-mcp/SKILL.md`). Over HTTP, skill requests require the same authentication as every other request, plus `read` scope under OAuth. Prompts (for example `mysql_setup_observability`) point models at those `skill://` URIs first, falling back to the relative file paths, overridable with `MYSQL_SKILL_PATH`, `MYSQL_DD_SKILL_PATH`, `MYSQL_OTEL_SKILL_PATH`, and `MYSQL_INFRA_SKILL_PATH`. You can also copy the folders into your agent manually (see below).

## Available Skills

| Skill | Description |
| --- | --- |
| **`mysql-mcp`** | Server guidelines: tool filtering, Code Mode (`mysql_execute_code`), instructions, infrastructure and observability pointers. |
| **`mysql-mcp-infrastructure`** | Recreating and verifying the local database test ecosystem, observability Compose templates, and examples. |
| **`mysql`** | MySQL (`8.4`/`9.7 LTS`/`26.10+`) & MariaDB (`11.8 LTS`/`12.x`) standards: `mysql2 >= 3.26.1` parameterization, pooling, online DDL, `utf8mb4`, TLS 1.3, and engine-specific JSON/`VECTOR` rules. |
| **`mysql-router`** | MySQL Router (`26.10.0.1+`) HA routing, transparent `6450` R/W splitting, Routing Guidelines, connection sharing, REST API, and TLS hot-reload. |
| **`mysqlsh`** | MySQL Shell (`26.10.0+`) AdminAPI (`routingGuidelines`, read replicas), parallel dump/load utilities, `util.checkForServerUpgrade`, and credential hygiene. |
| **`proxysql`** | ProxySQL (`3.0.13` Stable) MySQL & PostgreSQL proxy: hostgroups, query routing, multiplexing, HTTPS/mTLS REST & Prometheus, and security baselines. |
| **`opentelemetry`** | OpenTelemetry OTLP traces/metrics/logs (JS SDK `3.0` / `0.302+`, `gen_ai.*`/`mcp.*` + `params._meta`, native Cloudflare Workers OTel) and Prometheus `/metrics` hygiene. |
| **`datadog`** | Datadog `pup` CLI (`v3.0.1+`), OpenMetrics v2 scraping, dashboards, and containerized Agent hardening (upstream MIT-licensed `dd-*` sub-skills; see `datadog/LICENSE`). |

## Installation

Copy the desired skill folders into your AI assistant's skills directory (Antigravity, Cursor, Claude Code, etc.):

```bash
cp -r skills/mysql-mcp <your-agent-skills-directory>/
cp -r skills/mysql <your-agent-skills-directory>/
```

```powershell
Copy-Item -Recurse skills/mysql-mcp <your-agent-skills-directory>/
Copy-Item -Recurse skills/mysql <your-agent-skills-directory>/
```

> [!NOTE]
> `datadog/SKILL.md` is repo-owned (`mysql-mcp`); the remaining skills and `datadog` sub-skills are mirrored from a central source. Local edits to mirrored files may be overwritten on the next sync; propose changes upstream instead.
