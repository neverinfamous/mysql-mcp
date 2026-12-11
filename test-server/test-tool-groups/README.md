# MySQL MCP Tool Groups Testing Suite

**AGENT INSTRUCTIONS**

This folder contains modular test prompts covering every tool group. These prompts are strictly designed for direct MCP tool call validation.

## Follow Agent Instructions

When tasked with running tests from this folder, adhere to the following optimized protocol:

### Enable Anti-Hallucination Guardrails
- **Strict Parsing**: Read exact filenames from `../scripts/test-manifest.ts`. Cross-reference them with a live directory listing. Subagents MUST output `STATUS: SUCCESS` or `STATUS: FAILED_FILE_NOT_FOUND`. Halt immediately if a file is missing.
- **Checklist Integrity**: Take extreme care when updating statuses in `task.md`. Modify completion brackets only. Never alter or abbreviate filename strings.

### Enforce Execution Strictness

- **Direct Calls Exclusive**: Test tools ONLY using direct MCP tool calls (e.g., calling `mysql_analyze_table`). Do not use Code Mode (`mysql_execute_code`) or scripts to batch the tests.
- **Validation Strictness**: If you modify the codebase, run ONLY `pnpm run lint`, `pnpm run typecheck`, and `pnpm run build` (plus `pnpm run generate:instructions` if `src/constants/instructions/markdown/*.md` changed). Do NOT run `pnpm run test` or `pnpm run check`. Do NOT run validation for documentation-only changes. The coordinator will handle fixing broken tests at the end.
- **No Scripted Loops**: Each happy and error path must be tested individually with a distinct tool call. This simulates exact client interaction behavior.

### Verify Validation Targets

- **Happy Path Consistency**: Validate that each tool outputs exactly what is expected from the explicit checklist items given in the prompt.
- **Structured Error Path (P154)**: Ensure domain errors (e.g., nonexistent table) return an object `{"success": false, "error": "..."}`. A raw MCP error indicates a missing try/catch in the handler.
- **Zod Exceptions**: Pass `{}` missing required parameters or invalid types. The error string must not be a raw JSON array but must be cleaned up by the handler's error formatter.
- **Payload Limits**: Watch for payload bloat and explicitly log it as a warning if it risks overflowing context window token limits.
- **Sandbox Boundaries**: Ensure the server is configured with an `ALLOWED_IO_ROOTS` environment variable (e.g., `ALLOWED_IO_ROOTS=/tmp`). When testing filesystem-interacting tools (`backup`, `shell`), deliberately attempt directory traversal (e.g., `../..`) and provide paths outside the allowed roots. Assert that the operation is blocked and returns a structured `SECURITY_ERROR` rather than a raw exception.

### Track Metrics and Progress

- **Scratchpad**: Use `<appDataDir>\brain\<conversation-id>\task.md` as your scratchpad for testing and reporting results. DO NOT modify generated testing prompt files directly; fix prompt issues in `test-server/scripts/` (`test-manifest.ts`, `lib/render-template.ts`, `content/*.content.md`) and run `pnpm run generate:tests`.
- `| Tool | Direct Call (Happy Path) | Domain Error | Zod Empty Param | Alias Acceptance |`
  Never proceed to the final step until every tool in a given group is fully checked off.
- **Help Resources**: The server uses an Adaptive Instruction Architecture. Tool signatures are NOT injected into your prompt by default. You MUST read the corresponding `mysql://help/{group}` resource (e.g., `mysql://help/schema`) before testing to understand the expected parameters.
- **Session Token Usage**: Use `read_resource` on `mysql://metrics` at the end of your test group to capture the total `sessionTokenEstimate` and log it in your summaries.

### Perform Cleanup

- Direct write tests should operate on temporary tables or objects prefixed with `temp_`.
- When completed, explicitly drop all `temp_` artifacts.
- Update handlers or instructions if bugs are uncovered, regenerate `../code-map.md` via `pnpm run generate:code-map` (`scripts/update-code-map.ts`) if tool groups change (see `../test-seed.sql` for the test DB schema), then summarize your work.

## Access Available Test Files

> **Note**: Please refer to [`test-manifest.ts`](../scripts/test-manifest.ts) and the [`test-server/scripts/generate-tests.ts`](../scripts/generate-tests.ts) engine for the definitive test list and generation logic. Refer to [`coordinator-workflow.md`](coordinator-workflow.md) for the orchestration sequence.

## Begin Execution

Begin with any requested group prompt from this folder (e.g. `test-admin-audit-part1.md`), and execute the deterministic checklist line-by-line using direct tool calls only.
