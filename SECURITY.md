# 🔒 Security Policy

MySQL MCP implements security controls for database connections. It supports stdio and HTTP transports. It utilizes MCP v2 stateless architecture.

## 🛡️ Defend Your Database Infrastructure

### Prevent SQL Injection Vulnerabilities

**Identifier Sanitization** (`src/adapters/mysql/schemas/`)

- ✅ **Zod schemas** — Validates and quotes all table, column, schema, and index names across all tool groups.
- ✅ **MySQL identifier rules enforced** — start with letter/underscore, contain only alphanumerics, underscores, or $ signs
- ✅ **64-character limit** enforced (MySQL maximum)
- ✅ **Invalid identifiers** throw `InvalidIdentifierError`

**Parameterized Queries**

- ✅ **All user-provided values** use parameterized queries via `mysql2` library
- ✅ **Identifier sanitization** complements parameterized values — defense in depth

- ✅ **SQL Mode Assumption**: Single-pass SQL readonly/safety lexers (`validation.ts`, `readonly-context.ts`) assume default MySQL backslash-escape semantics; `NO_BACKSLASH_ESCAPES` is not supported.
- ✅ **Window Clause Allowlist**: Window tools (`mysql_stats_*`) validate `partitionBy` and `orderBy` as strict comma-separated qualified identifiers (plus `ASC`/`DESC` for `orderBy`), blocking expression/parenthesis breakouts.
- ✅ **Pooled Connection State Hygiene**: Shared pooled connections block session-mutating keywords (`USE`, `SET`, `LOCK`, `UNLOCK`, `PREPARE`, `EXECUTE`, `DEALLOCATE`, `START`, `BEGIN`, `XA`, `HANDLER`), `CREATE TEMPORARY TABLE`, `INTO @var`, `:=` assignments, advisory locks (`GET_LOCK`/`RELEASE_*`/`IS_*_LOCK`), `FLUSH TABLES ... WITH READ LOCK`/`FOR EXPORT`, `GET [CURRENT|STACKED] DIAGNOSTICS`, and multi-statements (`hasContentAfterTopLevelSemicolon`), while `DESCRIBE`/`DESC ANALYZE` match `EXPLAIN ANALYZE` read-only enforcement and dirty connections are destroyed via `ConnectionPool.destroyConnection`.
- ✅ **WHERE Predicate & PS-Fallback Coercion**: `validateWhereClause()` enforces balanced quotes/backticks/parens and rejects subqueries, comments, `:=`, `INTO @var`, and lock functions with `WHERE (${where})` wrapping; `toExecuteParams()` coerces non-scalar objects/undefined across both `.execute()` and `.query()` fallback paths.

### Prevent Data Leaks with Structured Errors

Every tool returns structured error responses — never raw exceptions or internal details:

```json
{
  "success": false,
  "error": "Descriptive message with context",
  "code": "MODULE_ERROR_CODE",
  "category": "VALIDATION_ERROR",
  "suggestion": "Actionable remediation hint",
  "recoverable": true
}
```

Error logic leverages the `MySQLMcpError` hierarchy (multiple distinct categories). It returns enriched payloads via `formatHandlerErrorResponse()`, which applies `redactInlineSecrets()` (including `redactSqlCredentials()`, `redactUrlCredentials()`, `KV_SECRET_RE`, `PASSWORD()`/`SHA2()` hash calls, charset introducers `_utf8mb4'...'`/`N'...'`, `:=` assignments, `authentication_string`, qualified/backticked secret columns, non-HTTP `12345/@host` URLs, and Bearer/Auth headers), `stripControlCharsDeep()` (sanitizing nested leaves with `__proto__` own-property protection), and idempotent `escapeSinglePercent()`, and sanitizes `details` and tool warnings before returning to clients. Error codes are module-prefixed. The server logs internal stack traces but never exposes them to clients.

## 🔐 Ensure Integrity with Input Validation

- ✅ **Zod schemas** — Validate all tool inputs at tool boundaries before database operations
- ✅ **Parameterized queries** — Use parameterized queries throughout — never string interpolation
- ✅ **Audit filters required** — `mysql_security_audit` requires at least one non-empty filter (`user`, `eventType`, or `startTime`) to prevent unbounded log scans and mass data extraction
- ✅ **Data masking aliases** — Validate aliases strictly at the MCP boundary to prevent evasion
- ✅ **Identifier sanitization** — Validate table, column, schema, and index names against injection

## 📁 Sandbox Operations with Filesystem Boundaries

A dedicated security sandbox strictly confines all file I/O operations exposed by the server. This includes MySQL Shell operations and Audit Subsystem snapshots.

- ✅ **`ALLOWED_IO_ROOTS` Enforcement** — operations must target absolute paths within administrator-configured directories. HTTP transports hard-fail on startup if omitted.
- ✅ **Path Traversal Prevention** — blocks traversal sequences (`..`), null bytes, URL query parameters, and Windows Alternate Data Streams (`:`).
- ✅ **Symlink Awareness** — resolves and asserts `realpath` to prevent escaping the sandbox via symlink targets.
- ✅ **Hidden Files Protection** — rejects dotfiles and hidden directory segments (`/.git/...`, `/.ssh/...`, etc.) throughout the path unless explicitly authorized.
- ✅ **Drive Letter Validation** — cross-platform compatible with strict Windows drive letter and UNC path checking.

## 🧪 Isolate Threats in Code Mode Sandbox

Code Mode executes user-provided JavaScript in a hardened `isolated-vm` sandbox. This includes multiple layers of defense-in-depth and fleet-standard restrictions. **These features are detailed prominently in the [README.md](README.md#-optimize-token-usage-with-code-mode).**

### Enforce Engine-Level Restrictions

- ✅ **Strict V8 Isolate Boundary** — executes within a physically separate V8 isolate (`isolated-vm`). Native host objects and prototypes cannot cross the boundary.
- ✅ **Memory & CPU Constraints** — enforced at the C++ level, including synchronous script timeouts and strict V8 heap limits.
- ✅ **Private Closure Reference Bridging** — injects `console` and `mysql.*` RPC bridges via `context.evalClosureSync()` private lexical closures so zero `ivm.Reference` handles are exposed on `globalThis`, and non-configurably wipes `Proxy`, `SharedArrayBuffer`, `WebAssembly`, `Atomics`, `WeakRef`, and `FinalizationRegistry` on `globalThis` after bootstrap.

### Validate Code Statically

- ✅ **AST & Blocked-Pattern Validation** — Acorn AST inspection and static regex rules block `require()`, `import()`, `eval()`, `Function`, `process`, `global`/`globalThis`, `with`, `.constructor` / `['constructor']`, `.__proto__`, `__defineGetter__`/`__defineSetter__`, and filesystem/network/system references.
- ✅ **Lexer-Safe Comment & Unicode Sanitization** — strips JS block/line comments via a quote- and template-expression-aware scanner (preventing `"https://..."` string-comment desynchronization), rejects Unicode/hex escapes, and applies NFKC normalization before pattern matching.
- ✅ **Configurable code input limit** — prevents payload-based resource exhaustion.

### Protect the Runtime

- ✅ **RPC Quotas & Ingress Bounds** — caps RPC API calls per execution (1,000 calls), concurrent in-flight RPCs (16), and serialized RPC argument payloads (1 MiB) to prevent host heap amplification, and rejects queued RPC calls once execution aborts.
- ✅ **Execution timeout** — clamps `timeout` (`1..30000` ms) and unconditionally calls `isolate.dispose()` on timeout to prevent unbounded isolate leaks.
- ✅ **Egress boundary enforcement** — caps serialized result payloads and `console.log` host-heap buffers (`maxResultSize`) while redacting sensitive tokens in outputs and error messages.
- ✅ **Rate limiting** — enforces per-client rate limits (`CODEMODE_RATE_LIMIT_MAX`), backed by Redis with automatic in-memory fallback.
- ✅ **Fail-closed readonly enforcement & adapter barrier** — when `readonly: true` (or `readOnly: true` / `read_only: true` with fail-safe OR semantics), write methods are derived dynamically from `readOnlyHint !== true` across all canonical methods, `METHOD_ALIASES`, `versioning`, and top-level bindings (verified by a fail-closed function-reference sweep), backed by an independent execution-scoped `AsyncLocalStorage` write barrier in `QueryExecutor` and `TransactionManager` (assuming `NO_BACKSLASH_ESCAPES` is disabled, as enforced by `ConnectionPool`).
- ✅ **Host process protection** — sandbox execution errors and exit shims return structured execution errors and can never invoke `process.exit()` on the host MCP server.
- ✅ **Audit logging** — logs every execution with UUID, client ID, metrics, and redacted code preview, while inner tool calls flow through `AuditInterceptor`; `AuditLogger` enforces `O_NOFOLLOW` on JSONL reads/writes, `lstat()` symlink rejection during rotation, and a `48 KiB` JSONL line cap (`32 KiB` args cap) strictly below `TAIL_READ_BYTES` (`64 KiB`).
- ✅ **Admin scope** — Code Mode requires `admin` scope when OAuth is enabled.
- ✅ **Tool-filter parity** — explicit `--tool-filter` exclusions (`-group`, `-tool`) are propagated into `mysql.*` sandbox bindings, while `--tool-filter codemode` and whitelist mode expose enabled/allowed groups (`mysql_execute_code` requires `admin` scope under OAuth).

## 🌐 Fortify Remote HTTP Transports

When running in HTTP mode (`--transport http`), the following security measures apply:

### Add Security Headers

- ✅ **DNS Rebinding Protection** — `hostHeaderValidation(buildAllowedHosts(...))` is actively enforced on incoming HTTP requests
- ✅ **X-Content-Type-Options: nosniff** — prevents MIME sniffing
- ✅ **X-Frame-Options: DENY** — prevents clickjacking
- ✅ **Content-Security-Policy: default-src 'none'; frame-ancestors 'none'** — prevents XSS and framing
- ✅ **Cache-Control: no-store, no-cache, must-revalidate** — prevents caching of sensitive data
- ✅ **Referrer-Policy: no-referrer** — prevents referrer leakage
- ✅ **Permissions-Policy: camera=(), microphone=(), geolocation=()** — restricts browser APIs

### Support HSTS

- ✅ **Strict-Transport-Security** header for HTTPS deployments
- ✅ Enable via `--enable-hsts` flag or `MCP_ENABLE_HSTS=true`

### Configure CORS

- ✅ **Origin whitelist (fail-closed default `[]`)** — default `corsOrigins` is `[]` (no wildcard `*`), with `Vary: Origin` header for caching
- ✅ **Optional credentials support** (`corsAllowCredentials`)
- ✅ **MCP-specific headers** allowed (`Mcp-Session-Id`, `Mcp-Protocol-Version`, `Last-Event-ID`)
- ✅ **Returns 429 Too Many Requests** with proper `Retry-After` headers when limits are exceeded
- ✅ **Slowloris DoS Protection** — strictly enforced timeouts at the transport layer prevent connection exhaustion (120s request/socket, 66s headers, 65s keep-alive)
- ✅ **Per-Principal Session & Subscription Quotas** — `SessionManager` enforces `MAX_SESSIONS = 1000` global and `MAX_SESSIONS_PER_PRINCIPAL = 50` per `(sub, client_id)` principal, while `SubscriptionManager` caps `resources/subscribe` at `64` URIs/session (`4096` total) with `{1,64}` identifier bounds

> **Reverse Proxy Note:** The server uses `req.socket.remoteAddress` for rate limiting. All requests may share the same IP behind reverse proxies. Pass `--trust-proxy` or set `TRUST_PROXY=true` to read the rightmost valid proxy-appended IP in `X-Forwarded-For` (falling back to `req.socket.remoteAddress` if invalid). Alternatively, apply rate limiting at the proxy layer instead.

### Restrict Request Limits

- ✅ **Memory Exhaustion Protection** — Streaming `maxBodySize` limits protect both Content-Length and chunked HTTP requests against memory exhaustion DoS

## 🔑 Control Access via OAuth 2.1 & Bearer Tokens

The server supports full OAuth 2.1 for production multi-tenant deployments. **These enterprise security features are detailed prominently in the [README.md](README.md#-protect-your-data-with-authentication).**

- ✅ **RFC 9728** Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
- ✅ **RFC 8414** Authorization Server Discovery with caching, HTTPS enforcement (loopback HTTP allowed only for local dev), DNS-resolved private/reserved IP SSRF blocking, `redirect: "error"`, and 64 KiB response caps
- ✅ **RFC 7591** Metadata schema parsing (`registration_endpoint` discovery; resource server does not host a DCR server)
- ✅ **JWT validation** with guarded JWKS retrieval (`jose.customFetch` SSRF/redirect/64 KiB caps, TTL: 1 hour), `protectedHeader.typ` allowlisting (`jwt`, `at+jwt`, `application/at+jwt`), and non-empty `sub` or `client_id` enforcement
- ✅ **MySQL-specific scopes**: `read`, `write`, `admin`, `full`, with runtime `db:{name}` (`hasDatabaseScope`) and `table:{db}:{table}` (`hasTableScope`) enforcement
- ✅ **Per-tool, batch & resource scope enforcement** — `scope-map.ts` derives tool scopes from `TOOL_GROUPS`, `TOOL_GROUP_SCOPES`, and `TOOL_SCOPE_OVERRIDES` (failing closed to `admin` for unknown tools); `RESTRICTED_WITHOUT_SQL_PARSER` blocks server-wide monitoring/replication/ProxySQL/Router/Cluster/shell/config tools under `db:*`/`table:*:*` grants; SQL and `where`/`filter`/`condition` parsers extract `db.func()` stored function targets; JSON-RPC 2.0 batch-array `tools/call` items (`Array.isArray(body)`), HTTP `/metrics`, `mysql://help*`, and principal-bound HTTP `/mcp` sessions (`sub`, `client_id`) enforce scopes via `runWithAuthContext`; and DB/audit/metrics resources mark `cacheScope: "private"`.
- ✅ **Bearer Token Auth**: Use `MCP_AUTH_TOKEN` with constant-time `timingSafeEqual` comparison executed after rate limiting.

> **⚠️ HTTP without Authentication:** Exposing HTTP transport without authentication grants unrestricted access to all clients.

## 🐳 Deploy Secure Docker Containers

### Run as Non-Root User

- ✅ **Dedicated user**: `app` (UID 1001) with minimal privileges
- ✅ **Restricted group**: `app` (GID 1001)

> **Note:** Administrators must restrict `/app/data` directory permissions on the host system.

### Harden the Container

- ✅ **Minimal base image**: Node.js Alpine image
- ✅ **Multi-stage build**: Build dependencies not in production image
- ✅ **Production pruning**: Uses pnpm install --prod and pnpm store prune in the runtime stage
- ✅ **Process isolation** from host system

### Hardened Runtime Image

- Runtime stage runs as UID `1001` (`app:app`), keeps `/app`, `/app/dist`, and `/app/skills` owned by `root:root` (read-only for `app`), grants `app:app` ownership only on `/app/data`, removes `npm`/`npx`/`pnpm` from the runtime layer, and upgrades Alpine edge `musl` / `musl-utils`.

### Mount Volumes Securely

```bash
# Secure volume mounting
docker run -i --rm -v ./data:/app/data writenotenow/mysql-mcp:latest --transport stdio --allowed-io-roots /app/data --mysql "mysql://mcp_user:secure_password@host.docker.internal:3306/testdb"
```

### Apply Resource Limits

```bash
# Apply resource limits
docker run -i --memory=1g --cpus=1 -v ./data:/app/data:rw -e ALLOWED_IO_ROOTS=/app/data writenotenow/mysql-mcp:latest --transport stdio --mysql "mysql://mcp_user:secure_password@host.docker.internal:3306/testdb"
```

## 🔐 Maintain Compliance with Secure Logs

### Enable Audit Subsystem

- ✅ **Dual Audit Log Architecture** — Primary MCP server writes to mcp-audit.jsonl. Grafana Alloy ingests mcp-audit.jsonl and routes to Loki. Exporter reads from mcp-audit.jsonl via AUDIT_LOG_PATH to compute metrics. Exporter isolates its own writes by setting `--audit-log` to exporter-audit.jsonl. The metrics server and exporter share a single process. Both operate on port 3000. This prevents port contention.
- ✅ **Exporter Healthcheck**: `wget --spider -q http://127.0.0.1:3000/metrics`
- ✅ **JSONL File Modes & Backup Decompression Caps** — audit JSONL logs are written with `0o600` (`0o700` dir), `BackupManager` gunzip decompression is bounded to 100 MiB, and `insightsManager` caps entries (`100`) with per-response `<untrusted_remote_content_<32-hex>>` nonce fencing.
- ✅ **Session Token Estimates** — robust burn-rate tracking appended to log entries
- ✅ **Pre-Mutation Snapshots (Backup)** — interceptor captures table states before destructive administration operations

### Redact Credentials

- ✅ **Redact Sensitive Fields** — Both `Logger` and `AuditLogger` (`--audit-redact`) redact sensitive credentials across args, errors, user identifiers, and headers.
- ✅ **Recursive sanitization** for nested objects

### Prevent Log Injection

- ✅ **Control character sanitization** — Both `Logger` and `AuditLogger` strip C0/C1 control characters and escape sequences across logged entries.
- ✅ **Prevents log forging** and escape sequence attacks

## 🔄 Automate Security in CI/CD Pipelines

- ✅ **CodeQL analysis** — automated static analysis on push/PR
- ✅ **pnpm audit** — dependency vulnerability checking (audit-level: moderate)
- ✅ **Dependabot** — automated dependency update PRs (weekly for npm and GitHub Actions)
- ✅ **Secrets scanning** — dedicated workflow for leaked credential detection
- ✅ **E2E transport parity** — Playwright suite validates streamable and stateless HTTP behavior
- ✅ **Bundled Agent Skills (`skills/`)** — The npm package ships an explicit `package.json` `files` whitelist of eight skills as static Markdown (plus a few vendored helper scripts under `datadog/agent-observability/`) served read-only over SEP-2640 (`skills/list`, `skills/get`, `skill://` reads). The server never executes skill scripts. Over HTTP, skill requests pass through the same authentication as all other requests and additionally require `read` scope under OAuth. `src/server/mcp-server/__tests__/bundled-skills.test.ts` enforces zero load warnings, the whitelist, and a machine-local-path scan.

## 🚨 Implement Operational Security Best Practices

### Follow Best Practices for Users

1. **Never commit database credentials** to version control — use environment variables
2. **Require OAuth 2.1 authentication for HTTP transport in production.**
3. **Restrict database user permissions** to minimum required
4. **Enable SSL** for database connections in production (`ssl=true` in connection string)
5. **Enable HSTS** when running over HTTPS (`--enable-hsts`)
6. **Configure CORS origins explicitly** — avoid wildcards
7. **Use resource limits** — apply Docker `--memory` and `--cpus` limits
8. **Apply rate limiting at the proxy layer** when deploying behind a reverse proxy
9. **Consider SHA-pinning** critical GitHub Actions in CI workflows for supply-chain defense-in-depth

### Follow Best Practices for Developers

1. **Parameterized queries only** — never interpolate user input into SQL strings
2. **Zod validation** — all tool inputs validated via schemas at tool boundaries
3. **No secrets in code** — use environment variables (`.env` files are gitignored)
4. **Typed error classes** — descriptive messages with context; don't expose internals
5. **Regular updates** — keep Node.js and pnpm dependencies updated
6. **Security scanning** — regularly scan Docker images for vulnerabilities

## 📋 Verify with the Security Checklist

- [x] Parameterized SQL queries throughout
- [x] Identifier sanitization (table, column, schema, index names)
- [x] Input validation via Zod schemas
- [x] Filesystem boundary sandbox (`ALLOWED_IO_ROOTS`) for all file I/O operations
- [x] Code Mode sandbox isolation (true separate V8 isolate via isolated-vm + private `evalClosureSync` bridges + `Proxy` nullified)
- [x] Code Mode native prototype isolation (objects cannot cross isolate boundary)
- [x] Code Mode AST + blocked-pattern validation (quote/template-aware comment lexer + Unicode/NFKC checks)
- [x] Code Mode fail-closed readonly enforcement (`readOnlyHint !== true` + alias/top-level reference sweep + `AsyncLocalStorage` adapter barrier)
- [x] Code Mode egress size boundary & sensitive preview redaction
- [x] Code Mode RPC Quotas
- [x] Code Mode execution timeout (dynamically configurable)
- [x] Code Mode rate limiting (configurable via `CODEMODE_RATE_LIMIT_MAX`, Redis-backed with in-memory fallback)
- [x] Code Mode audit logging
- [x] HTTP bounds limits
- [x] Configurable CORS with origin whitelist
- [x] Rate limiting (configurable via `MCP_RATE_LIMIT_MAX`, Redis-backed with in-memory fallback)
- [x] Slowloris DoS timeouts (strictly enforced at transport layer)
- [x] DNS rebinding protection via Host header validation
- [x] Security headers (CSP, X-Content-Type-Options, X-Frame-Options, Cache-Control, Referrer-Policy, Permissions-Policy)
- [x] HSTS (opt-in)
- [x] OAuth 2.1 with JWT/JWKS validation (RFC 9728, RFC 8414)
- [x] MySQL-specific scope enforcement (`read`, `write`, `admin`, `full`, `db:{name}`, `table:{db}:{table}`)
- [x] Per-tool scope enforcement via `AsyncLocalStorage`
- [x] Credential redaction in logs
- [x] Log injection prevention
- [x] Non-root Docker user
- [x] Multi-stage Docker build with production pruning
- [x] Transitive dependency CVE patching in Dockerfile
- [x] CI/CD security pipeline (CodeQL, pnpm audit, secrets scanning)
- [x] Structured error responses (no internal details leaked)
- [x] Comprehensive security documentation

## 🚨 Disclose Vulnerabilities Responsibly

| Version | Supported |
| ------- | --------- |
| Current Major Version | ✅        |
| Previous Major Version | ✅        |

If you discover a security vulnerability:

1. **Do not** open a public GitHub issue
2. **Email** security concerns to: **admin@adamic.tech**
3. **Include** detailed reproduction steps and potential impact
4. **Allow** reasonable time for a fix before public disclosure

### Review Response Timeline

- **Initial Response**: Within 48 hours
- **Status Update**: Within 7 days
- **Fix Timeline**: Depends on severity

We appreciate responsible disclosure. We will acknowledge your contribution in our release notes.

## 🔄 Maintain Protection with Security Updates

- **Container updates**: Rebuild Docker images when base images are updated
- **Dependency updates**: Keep npm packages updated via `pnpm audit` and Dependabot
- **Database maintenance**: Run `OPTIMIZE TABLE` and `ANALYZE TABLE` regularly for optimal performance
- **Security patches**: Apply host system security updates

Security-first principles drive the mysql-mcp server design. It protects your databases. It maintains excellent performance and full MySQL capability.


