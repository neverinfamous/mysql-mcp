## Group Focus (Ecosystem Server Target)

> **Instructions**: The subagent MUST autonomously generate and execute exhaustive, deterministic tests for the explicitly required ecosystem tools below using live direct MCP tool calls (**zero usability fuzzing**).
>
> **CRITICAL EXECUTION REQUIREMENTS**:
> 1. **Target `mysql-ecosystem` Server**: You MUST call all `cluster`, `proxysql`, `router`, and `shell` tools against `ServerName: "mysql-ecosystem"` (never against the standard `mysql` server).
> 2. **Live + Graceful Degradation Parity**: Assert live happy paths against the running ecosystem containers (`mysql://help/{group}`), AND assert graceful degradation when optional endpoints/binaries are unavailable or misconfigured (`EXTENSION_MISSING` for Group Replication/Cluster, `source: "group_replication"` fallback for `mysql_cluster_instances`, structured `{ success: false, error, code, category }` for unreachable Router/404 pool, and structured `{ success: false, error }` for ProxySQL/Shell version mismatch or missing binary).
> 3. **Sandbox I/O Boundaries**: For Shell dump/export/import tools (`mysqlsh_*`), assert that paths outside `ALLOWED_IO_ROOTS` or traversal paths (`../../etc/passwd`) fail with `SECURITY_ERROR` rather than executing or leaking raw exceptions.
> 4. **Strict Schema Adherence**: Adhere strictly to defined tool schemas in native MCP tool definitions, `mysql://help/{group}`, or `src/adapters/mysql/schemas/` and verify structured `{ success: false, error, code, category, suggestion, recoverable }` errors on invalid/empty inputs.
