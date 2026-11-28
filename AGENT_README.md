# 🤖 Agent README: mysql-mcp (`io.github.neverinfamous/mysql-mcp`)

> **[System Instruction]** You are reading the `AGENT_README.md` for the `mysql-mcp` repository. This file serves as the master index for autonomous AI agents navigating, auditing, or developing this codebase. 

`mysql-mcp` is a Model Context Protocol (MCP) server providing AI agents with access to MySQL. The server implements stdio and HTTP transports (supporting MCP v2 stateless architecture via NodeStreamableHTTPServerTransport), full OAuth 2.1 authentication, and a C++ V8 isolate engine for sandboxed JavaScript execution (Code Mode).

---

## 🗺️ Master Navigation

Do NOT randomly `grep` or guess the repository structure. Use the following references:

| File / Location | Purpose |
|-----------------|---------|
| [test-server/code-map.md](test-server/code-map.md) | **[CRITICAL]** Architectural map. Details directory layout, tool-to-handler mappings, and the typed error class hierarchy. Read this before modifying tools. |
| [test-server/tool-reference.md](test-server/tool-reference.md) | Categorized tool inventory mapping functional groups. |
| [src/constants/instructions/markdown/](src/constants/instructions/markdown/) | The source markdown files for the compiled instructions sent to connecting clients. Handled dynamically via `mysql://help` resources. |
| [SECURITY.md](SECURITY.md) | Security policy, vulnerability management, and authentication rules. |
| [skills/AGENT_README.md](skills/AGENT_README.md) | The modular skill suite instructions for AI assistants. |

---

## 🛠️ Development & Quality Gates

When committing changes to `mysql-mcp`, you **MUST** adhere to the following rules:

1. **Strict Validation**: Always run `pnpm run lint`, `pnpm run typecheck`, `bun test-server/scripts/verify-ssot.ts` (to scratch), `pnpm run test:zod` (fails on top-level JSON-RPC `-32602` errors as well as `result` validation errors), and targeted tests before finalizing tasks.
2. **Never Bypass Checks**: Do not use `@ts-ignore`, `eslint-disable`, or `test.skip()`. Hard-fail on security gates. Fix the root cause.
3. **Security Invariants**: Maintain per-tool `scope-map.ts` parity (fail-closed unknown-tool default + JSON-RPC 2.0 batch-array `checkToolScope` enforcement + live `runWithAuthContext`) and single-pass state-machine SQL lexing in `adapters/database-adapter/validation.ts` and `codemode/readonly-context.ts` (preserving executable `/*! ... */` comments and `-- ` whitespace without multi-pass regex desync).
4. **Structured Errors Only**: Handlers must **never** throw raw exceptions (or leak MCP protocol errors). Always wrap failures in the `ErrorResponse` interface using `formatHandlerErrorResponse()` (e.g., returning `{ success: false, error: "...", code: "NOT_FOUND", category: "query", suggestion: "...", recoverable: true }`).
5. **Decentralized Zod Schemas**: Input schemas live in `src/adapters/mysql/schemas/`. Do not clutter handler logic with inline schemas. Use the dual-schema pattern (`Base` vs `Preprocess`) to handle parameter aliasing cleanly.
6. **Exporter Audit Log Configuration**: Primary MCP server writes to `mcp-audit.jsonl`. Grafana Alloy ingests ONLY `mcp-audit.jsonl` (using `tail_from_end = true` + `file_watch` `1s`–`5s` over WSL2 `9p`) and routes to Loki (`mem_limit: 512m`, `GOMEMLIMIT=400MiB`). Exporter reads from `mcp-audit.jsonl` via `AUDIT_LOG_PATH` to compute metrics, isolates its own writes via `--audit-log exporter-audit.jsonl`, and sets `ALLOWED_HOSTS=mysql-mcp-exporter,localhost,127.0.0.1` so Prometheus and Datadog scrapes pass DNS-rebinding `Host` validation. The metrics server and exporter share a single process on port 3000.
7. **Exporter Healthcheck**: `wget --spider -q http://127.0.0.1:3000/metrics`

## 🐚 MySQL Shell Integration (mysqlsh)

The `mysql-mcp` server natively exposes MySQL Shell functionality to agents.
- **Environment Variable**: Configure the shell port using `MYSQL_XPORT: "33060"` (or your custom port).
- **Available Tools**: Native tools for schema dumps, full instance backups, parallel table/JSON imports, upgrade verification, and ad-hoc script execution.

---

## ⚡ Code Mode (`isolated-vm`) Boundary

`mysql_execute_code` operates inside a physically separate C++ V8 isolate. 
- **NO Host Access**: The sandbox blocks `require`, `import`, `process`, and `eval`. 
- **Bridging**: MySQL API calls are injected via native C++ references (`ivm.Reference`). All tool calls from Code Mode flow through the `AuditInterceptor`.
- **Modifications**: When modifying Code Mode (`src/codemode/*`), tread carefully with memory allocation and synchronous timeouts. 

---

## 🧪 Testing Matrices

The repository contains these testing environments:

- **E2E & Unit**: `src/__tests__/`, `src/audit/*.test.ts`, and `tests/e2e/`. Run via `pnpm run test` and `pnpm run test:e2e`.
- **Advanced Agent Testing**:
  - `test-server/test-advanced/`: Deterministic second-pass Code Mode stress testing and connection saturation.
  - `test-server/test-codemode/`: Deterministic JSON-RPC validation via `mysql_execute_code`.
  - `test-server/test-tool-groups/`: Direct JSON-RPC tool group functionality.
  - `test-server/test-usability/`: Code Mode fuzzing, prompt tuning, hallucination reduction.
  - `test-server/test-usability-direct/`: Direct tool invocation usability and schema fuzzing.
  > 🛑 **CRITICAL RULE:** `test-server/scripts/test-manifest.ts` is the single source of truth generating all markdown tests in the folders above via the `generate-tests.ts` engine. Manual editing of the generated test files is **STRICTLY FORBIDDEN**.

---

## 💡 Relevant Agent Skills

If available in your workspace customization roots, load these skills (via slash commands or triggers) when performing related work:

- **`/mysql`**: Master schema and configuration guidelines for strict MySQL querying.
- **`/mysql-mcp`**: Architectural guidelines for interacting with this specific server and its Code Mode API.
- **`/mysql-router`**: Guidelines for MySQL Router.
- **`/mysqlsh`**: Guidelines for MySQL Shell.
- **`/proxysql`**: Guidelines for ProxySQL.
- **`/mysql-mcp-infrastructure`**: Guidelines for infrastructure.
- **`/datadog`**: Guidelines for Datadog observability.
- **`/opentelemetry`**: Guidelines for OpenTelemetry.

## Repository Map

<!-- BEGIN: REPO_TREE -->
```text
mysql-mcp/
├── .github/ (13 files)                     # GitHub Actions CI, Docker, CodeQL, and Dependabot workflows
├── examples/ (58 files)                    # Observability, deployment, and client configuration examples
├── releases/ (18 files)                    # Release notes archive
├── scripts/                                # Verification, generation, and smoke test scripts
│   ├── lib/ (1 file)                       # Annotation audit rules and allowlists for test-tool-annotations.mjs
│   ├── generate-server-instructions.ts     # Compiles markdown help into server-instructions.ts
│   ├── generate-social.mjs                 # Playwright social preview image generator
│   ├── README.md                           # Cluster management and script usage guide
│   ├── test-cli-sessions.mjs               # CLI session persistence verification script
│   ├── test-progress.mjs                   # MCP progress notification verification script
│   ├── test-prompts.mjs                    # MCP prompt registration and argument smoke test
│   ├── test-sessions.mjs                   # HTTP transport session lifecycle smoke test
│   ├── test-subscriptions-sdk.mjs          # Resource subscription SDK verification script
│   ├── test-tool-annotations.mjs           # Tool annotation policy verification script
│   ├── test-zod-errors.mjs                 # Zod structured error formatting check
│   ├── update-code-map.ts                  # Regenerates tool-group tables in test-server/code-map.md
│   └── verify-schemas.mjs                  # JSON schema & Zod contract verification script
├── skills/ (74 files)                      # Bundled SEP-2640 MySQL agent skills and references
├── src/                                    # MySQL MCP Server TypeScript source
│   ├── __tests__/ (15 files)               # Co-located adapter, CLI, and core unit tests
│   ├── adapters/ (436 files)               # MySQL adapter, 24 tool groups, AdminAPI, Router, and ProxySQL
│   ├── audit/ (13 files)                   # AuditInterceptor, JSONL audit logs, and backup/diff logs
│   ├── auth/ (20 files)                    # OAuth 2.1, JWT/JWKS verification, and scope enforcement
│   ├── cli/ (11 files)                     # CLI option parsing and server configuration helpers
│   ├── codemode/ (33 files)                # Isolated-VM sandboxed Code Mode runtime and bridges
│   ├── constants/ (63 files)               # Compiled and markdown server instructions and defaults
│   ├── filtering/ (3 files)                # Dynamic tool-group filter parser and registry
│   ├── logging/ (3 files)                  # Structured stderr/file logging utilities
│   ├── observability/ (16 files)           # OpenTelemetry tracing, Prometheus metrics, and exporters
│   ├── pool/ (2 files)                     # MySQL connection pool management
│   ├── progress/ (3 files)                 # MCP progress token tracking and notification emitter
│   ├── server/ (20 files)                  # MCP server initialization and request handlers
│   ├── transports/ (18 files)              # stdio and Streamable HTTP transports
│   ├── types/ (9 files)                    # Shared TypeScript interfaces and MCP type definitions
│   ├── utils/ (19 files)                   # SQL identifier quoting, error formatting, and helpers
│   ├── cli.ts                              # CLI binary entrypoint
│   ├── index.ts                            # Programmatic library and server entrypoint
│   └── version.ts                          # Runtime package.json version loader
├── test-server/                            # Deterministic testing matrices, infrastructure, and code maps
│   ├── infrastructure/ (54 files)          # Local MySQL InnoDB Cluster, Router, ProxySQL, and OTel Docker stack
│   ├── scripts/ (16 files)                 # Manifest-driven test generation and DB reset scripts
│   ├── test-advanced/ (6 files)            # Deterministic second-pass Code Mode stress tests
│   ├── test-tool-groups/ (151 files)       # Direct tool-group deterministic checklists
│   ├── test-usability/ (133 files)         # Code Mode prompt tuning and fuzzing prompts
│   ├── test-usability-direct/ (134 files)  # Direct tool invocation fuzzing prompts
│   ├── AGENT_README.md                     # Testing infrastructure guide for agents
│   ├── code-map.md                         # Architecture and tool code map
│   ├── test-preflight.md                   # Pre-flight server instructions and resource audit
│   ├── test-prompts-notes.md               # Human-readable prompt testing instructions
│   ├── test-prompts.sql                    # Seed SQL for prompt testing
│   ├── test-resources.md                   # Resource URI testing checklist
│   ├── test-seed.sql                       # Core MySQL test database seed SQL
│   ├── test-system.db                      # Reference SQLite system test artifact
│   └── tool-reference.md                   # Complete MCP tool catalog and parameter reference
├── tests/                                  # End-to-end Playwright test suite
│   ├── e2e/ (54 files)                     # Playwright MCP protocol, transport, and OAuth specs
│   └── AGENT_README.md                     # Playwright E2E test execution guide
├── AGENT_README.md                         # Agent-optimized repository quick reference
├── CHANGELOG.md                            # Version changelog
├── DOCKER_README.md                        # Docker Hub image overview
├── Dockerfile                              # Multi-stage container build
├── eslint.config.js                        # ESLint flat configuration
├── package.json                            # Dependencies, bin entrypoint, and pnpm scripts
├── playwright.config.ts                    # Playwright E2E configuration
├── README.md                               # Human-readable project documentation
├── SECURITY.md                             # Security policy and vulnerability disclosure
├── tsconfig.json                           # TypeScript strict configuration
└── vitest.config.ts                        # Vitest unit/integration configuration
```
<!-- END: REPO_TREE -->
