# mysql-mcp Agent Skills

This directory contains AI agent skills (`agentskills.io`) for operating `mysql-mcp` and its MySQL ecosystem safely. The files are distributed with the npm package and Docker image, and `mysql-mcp` serves them read-only over the MCP skills protocol (SEP-2640): clients can call `skills/list` / `skills/get` or read `skill://<name>/SKILL.md` resources (for example `skill://mysql-mcp/SKILL.md`). Over HTTP, skill requests require the same authentication as every other request, plus `read` scope under OAuth. Prompts (for example `mysql_setup_observability`) point models at those `skill://` URIs first, falling back to the relative file paths, overridable with `MYSQL_SKILL_PATH`, `MYSQL_DD_SKILL_PATH`, `MYSQL_OTEL_SKILL_PATH`, and `MYSQL_INFRA_SKILL_PATH`. You can also copy the folders into your agent manually (see below).

## Available Skills

| Skill | Description |
| --- | --- |
| **`mysql-mcp`** | Server guidelines: tool filtering, Code Mode (`mysql_execute_code`), instructions, infrastructure and observability pointers. |
| **`mysql-mcp-infrastructure`** | Recreating and verifying the local database test ecosystem, observability Compose templates, and examples. |
| **`mysql`** | MySQL/MariaDB production rules: parameterized queries, connection pooling, strict schema configuration. |
| **`mysql-router`** | MySQL Router routing and InnoDB Cluster integration standards. |
| **`mysqlsh`** | MySQL Shell AdminAPI, dump/load utilities, and scripting automation. |
| **`proxysql`** | ProxySQL hostgroups, query routing, multiplexing, and firewall configuration. |
| **`opentelemetry`** | OpenTelemetry OTLP traces/metrics/logs, `gen_ai.*` conventions, and Prometheus `/metrics` hygiene. |
| **`datadog`** | Datadog `pup` CLI, OpenMetrics v2 scraping, dashboards, and containerized Agent hardening (upstream MIT-licensed `dd-*` sub-skills; see `datadog/LICENSE`). |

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
> These skills are mirrored from a central source. Local edits may be overwritten on the next sync; propose changes upstream instead.
