## Hallucination & Usability Fuzzing

> **Instructions**: You must organically fuzz the tool group using direct MCP tool calls (`mysql_*`) across Direct MCP validation boundaries:
> 1. **Parameter & Alias Drift**: Test intuitive parameter aliases, wrong types, empty `{}` payloads, positional vs object confusion, and hallucinated unknown keys directly in MCP tool payloads.
> 2. **Direct vs Code Mode Parity**: Verify Direct Zod validation + `applySdkPatch()` intercepts invalid types and unknown/hallucinated keys cleanly (never silently stripping keys or leaking raw `-32602` errors).
> 3. **Structured Errors Only**: Ensure every rejected or fuzzed input returns structured `{ success: false, error, code, category, suggestion, recoverable }` (or `🛠️ AUTONOMOUS HEALING:` hints), never unhandled exceptions or `FAILED_FILE_NOT_FOUND`.
> 4. **Scale-Gated Healing**: Apply small, surgical fixes in-pass (never start major refactors unilaterally without notifying the user).
