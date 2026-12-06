# MySQL MCP Tool Groups Testing - Phase 2: Dev-power

> **This is a sharded workflow phase.** The main test suite has been split into phases to prevent context window exhaustion.

## Execution Rules

Follow the exact same workflow rules defined in the [Master Coordinator Index](coordinator-workflow.md).

1. **State Management:** Before starting, create a `task.md` artifact with the 17 tests listed below as a checklist. Update it after each test.
2. **Execution:** Execute tests sequentially. Invoke a single `self` subagent for each test.
3. **Reporting:** When a subagent finishes, kill it to save context. You MUST report progress to me using this exact format:
   `Test X (<name>) out of 17: A Prompt Fixes / B Code Fixes / C Infrastructure Absent`

## Subagent Instructions

When calling `invoke_subagent`, you MUST use the following exact prompt (replacing `{test_file}`):

<subagent_prompt>

<task>

Read and execute the deterministic tool-group test: {test_file} (located in `test-server/test-tool-groups/`).

</task>

<instructions>

Follow the rules in `coordinator-workflow-phase2-dev-power.md`, subject to these strict overrides:

1. **Direct MCP Testing:** Test tools deterministically using `call_mcp_tool` (strict schema adherence, zero usability fuzzing). DO NOT use `run_command` to execute bash scripts as a substitute for MCP tools.

2. **Environment Immutability:** DO NOT modify `mcp_config.json` manually to change ports or environment variables (e.g., bypassing the router). You must test against the default environment provided.

3. **No Full Validation:** DO NOT run `pnpm run check` or `pnpm run test` manually. The user will run the tests.

4. **Code Fixes & TDD Verification:** If you make a code fix to resolve an issue, you MUST verify it. First, run `pnpm run lint`, `pnpm run typecheck`, and `pnpm run build` to ensure your code is clean and `dist/` is up to date. If you edit any `src/constants/instructions/markdown/*.md` files, you MUST run `pnpm run generate:instructions` before building. Then, PAUSE and ask the user to manually click the "Refresh" button in the IDE UI to restart the affected MCP server before you continue testing. DO NOT attempt to restart the server as it will not work in AntiGravity.

5. **Infrastructure Absent:** If a tool's primary execution (the "happy path") cannot be completed due to missing infrastructure, credentials, or binaries, you MUST count it as "Infrastructure Absent" (e.g., +1 Infrastructure Absent). You may fix the code to handle the missing infrastructure gracefully, but you MUST still report it as Infrastructure Absent. _(Note: As stated in the test files, replication tests returning `null` on the primary node is a VALID success state, not an infrastructure absence)._

6. **Handoff:** When complete, stop calling tools to await further instructions. DO NOT loop.

7. **Database Locks:** If a test requires DDL operations and fails due to `super_read_only`, you MUST toggle the lock using `run_command` to execute `node test-server/infrastructure/scripts/toggle-super-read.mjs OFF` before the test, and `ON` after. Do not attempt to use `docker exec` or `mysql-node1`.

8. **DO NOT Edit the Test Markdown File:** The `{test_file}` is strictly read-only. DO NOT check the `[ ]` task boxes or fill out the markdown tables inside it, as your manual edits will be wiped out by the generator script. Track all your findings, deterministic payloads, and results strictly via `mj_execute_code` in your `memory-journal-mcp` entry and your final summary.

- Note: mysql-mcp is project #9 in the memory-journal-mcp system/database.

When creating memory journal entries via `mj_execute_code`, use this exact format to ensure success:

```javascript
mj.core.createEntry({
  content: "Your concise summary of findings/bug fixes here...",
  entry_type: "bug_fix", // or "project_decision" (do NOT use "retrospective")
  tags: ["testing", "mysql-mcp"],
  workspace_id: "mysql-mcp",
  project_number: 9,
});
```

</instructions>
</subagent_prompt>
## Test Sequence Queue

1. `test-fulltext-part1a.md` (**MUST PASS FIRST**)
2. `test-fulltext-part1b.md`
3. `test-fulltext-part2a.md`
4. `test-fulltext-part2b.md`
5. `test-performance-analysis-queries-part1.md`
6. `test-performance-analysis-queries-part2.md`
7. `test-performance-analysis-system-part1.md`
8. `test-performance-analysis-system-part2a.md`
9. `test-performance-anomaly-part1.md`
10. `test-performance-anomaly-part2.md`
11. `test-schema-management-part1a.md`
12. `test-schema-management-part1b.md`
13. `test-schema-management-part2a.md`
14. `test-schema-management-part2b.md`
15. `test-schema-routines-part1.md`
16. `test-schema-routines-part2.md`
17. `test-schema-routines-part3.md`

## Completion

Once this phase is complete, provide the user a summary.
