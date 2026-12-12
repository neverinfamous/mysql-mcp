## Group Focus: concurrency

This document provides deterministic testing instructions to validate the server's connection pool, `MAX_CONCURRENT_RPCS = 16` sandbox concurrency guard, query queuing, and V8 isolate isolation under Code Mode.

## Tasks

### 1. Within-Limit Pool Concurrency (`<= 16` Concurrent RPCs)
- Use `mysql_execute_code` to execute **16** concurrent `SELECT SLEEP(0.25)` queries via `Promise.all()` (matching `MAX_CONCURRENT_RPCS = 16` in `src/codemode/sandbox-ivm.ts`), or 32 queries in two sequential batches of 16.
- Verify all queries succeed cleanly and the server queues against the MySQL connection pool limit without throwing `ECONNREFUSED`, `Too many connections`, or `RateLimitError`.

### 2. Sandbox `MAX_CONCURRENT_RPCS = 16` Burst Guard
- Execute a deliberate burst exceeding the per-isolate concurrency cap (e.g., **20** concurrent `SELECT 1` calls in a single `Promise.allSettled()`).
- Verify that excess calls beyond 16 are rejected with a structured `RateLimitError` (`Maximum concurrent RPC calls (16) exceeded`) while the isolate and connection pool remain healthy for subsequent queries.

### 3. Mixed Workload Concurrency (`<= 16` Concurrent RPCs)
- Use `Promise.all()` to execute a within-limit mix of reads (`SELECT`) and writes (`INSERT`, `UPDATE`) on a test table concurrently (e.g., **8 reads + 8 writes = 16 total**).
- **CRITICAL:** Ensure `UPDATE` queries are strictly targeted to individual specific rows (e.g. `UPDATE table SET val = val + 1 WHERE id = 1`) rather than blanket conditions (`WHERE id > 0`). Blanket updates executed concurrently will trigger InnoDB gap locks, causing deliberate lock wait timeouts and stalling the test.
- Verify all 16 operations succeed and no deadlocks or connection drops occur.

### 4. Connection Leak Prevention & Isolate State Isolation
- Deliberately execute a code snippet that sets a top-level isolate marker (e.g., `var __leakCheck = true`; note `globalThis.` is blocked by the static code validator) and throws an error midway through a transaction or concurrent batch.
- **CRITICAL**: When the code throws an error, the `mysql_execute_code` tool will legitimately return an `ERROR` status (`EXECUTION_ERROR`). This is EXPECTED behavior. Acknowledge the error, ensure your agent loop doesn't get stuck, and run a subsequent `mysql_execute_code` call verifying that (a) the connection pool is not exhausted and (b) `typeof __leakCheck === "undefined"` (fresh V8 isolate).

### 5. Failure Aggregation Contract
- Collect any assertion mismatches into a `failures: string[]` array across Tasks 1–4 and assert `failures.length === 0` (reporting exact failure messages if non-empty).
