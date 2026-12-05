# Agent Security Invariants — `mysql-mcp`

Follow these repository-specific security invariants alongside `AGENT_README.md` and `SECURITY.md`:

1. **Outbound Auth & HTTP SSRF**: All outbound OAuth discovery and JWKS fetches must flow through `src/auth/outbound-fetch.ts` (`validateOutboundUrl`, `createGuardedFetch`, `readBoundedJson`) enforcing HTTPS (loopback HTTP opt-in only), DNS-resolved private/reserved IP blocking, `redirect: "error"`, and 64 KiB body caps.
2. **JWT Validation Claims**: `TokenValidator` must enforce asymmetric `algorithms`, `protectedHeader.typ` allowlisting (`ALLOWED_JWT_TYPS`), and non-empty `sub` or `client_id`.
3. **Strict Window & SQL Clause Parsers**: Never reuse `validateWhereClause()` on `ORDER BY` or `PARTITION BY` clauses; validate column lists strictly via `validateOrderByClause` / `validatePartitionByClause` (`validateQualifiedIdentifier` + optional `ASC`/`DESC`).
4. **Code Mode Filter & RPC Bounds**: Keep `MysqlApi` aligned with explicit `--tool-filter` exclusions via `adapter.getExcludedTools()` (`getExplicitlyExcludedTools`), and preserve RPC ingress byte caps (`1 MiB`), in-flight concurrency limits (`16`), `reviveBuffers` depth limits, and `abortSignal.aborted` latches in `src/codemode/sandbox-ivm*.ts`.
5. **Error & Variable Redaction**: Direct tool error responses (`formatHandlerErrorResponse`, `formatErrorToolResult`), audit fallback stderr logs, and `SHOW GLOBAL VARIABLES` (`mysql://variables`, `mysql_show_variables`) must redact inline credentials (`redactInlineSecrets`, `redactSensitiveVariableMap`) and sanitize C0/C1 control characters.
