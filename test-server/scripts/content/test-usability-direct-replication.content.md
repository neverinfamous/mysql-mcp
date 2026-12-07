## Hallucination & Usability Fuzzing

> **Instructions**: You must organically fuzz the tool group using direct MCP tool calls (`mysql_*`) across Direct MCP validation boundaries:
> 1. **Parameter & Alias Drift**: Test intuitive parameter aliases, wrong types, empty `{}` payloads, positional vs object confusion, and hallucinated unknown keys directly in MCP tool payloads.
> 2. **Direct vs Code Mode Parity**: Verify Direct Zod validation + `applySdkPatch()` intercepts invalid types and unknown/hallucinated keys cleanly (never silently stripping keys or leaking raw `-32602` errors).
> 3. **Structured Errors Only**: Ensure every rejected or fuzzed input returns structured `{ success: false, error, code, category, suggestion, recoverable }` (or `🛠️ AUTONOMOUS HEALING:` hints), never unhandled exceptions or `FAILED_FILE_NOT_FOUND`.
> 4. **Scale-Gated Healing**: Apply small, surgical fixes in-pass (never start major refactors unilaterally without notifying the user).

> **Replication Context Guardrail**: Tools like `mysql_replication_lag` and `mysql_slave_status` rely on `SHOW REPLICA STATUS`. Because the default test environment connects via a router (`6446`) which directs traffic to the Primary node, these tools will correctly return `null` or empty metrics. This is the **expected and valid success state** for testing. DO NOT mark this as an "Infrastructure Absent" failure, and DO NOT attempt to reconfigure `mcp_config.json` to hit the replica node directly unless explicitly requested.
