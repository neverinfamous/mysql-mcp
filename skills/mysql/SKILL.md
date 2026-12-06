---
name: mysql
compatibility: "MySQL 8.4 LTS / 9.7 LTS / 26.10+, MariaDB 11.8 LTS / 12.x, mysql2 >= 3.26.1"
metadata:
  version: "2.0.0"
  tags: "agent-skill"
description: |
  Use when designing, querying, or managing a MySQL or MariaDB database (InnoDB, utf8mb4, mysql2).
  Enforces parameterized queries, connection pooling, strict sql_mode (STRICT_TRANS_TABLES), TLS 1.3, and engine-accurate JSON/VECTOR usage.
  Require the user to name the database engine explicitly before triggering; never guess.
  Do NOT use for PostgreSQL, SQLite, ORM migrations, ProxySQL/Router/mysqlsh orchestration, or mysql-mcp tool/Code Mode workflows.
---

# MySQL / MariaDB Production Standards

Operational and security standards for **MySQL** (`8.4 LTS`, `9.7 LTS`, `26.10+` CalVer Innovation) and **MariaDB** (`11.8 LTS`, `12.x`).

> [!CAUTION]
> **HITL GATE**: Obtain explicit user confirmation before running destructive DDL/DCL or schema-rebuilding operations (`TRUNCATE TABLE`, `DROP TABLE`, `DROP DATABASE`, `DROP INDEX`, `DROP VIEW`, `DROP USER`, `GRANT`/`REVOKE`, `ALTER TABLE ... DROP COLUMN`/`RENAME COLUMN`, or table-rebuilding `ALTER TABLE`), unless covered by a pre-approved execution plan. Never infer intent for unguarded `DELETE`/`UPDATE`.

## 1. Query Safety & Execution Rules

- **Prepared Statements & `mysql2`**: Use server-side prepared statements (`execute()` with `?` placeholders) and target `mysql2 >= 3.26.1` (`3.25.0` fixes `CVE-2026-139877` for `query()`/`escape()` under `NO_BACKSLASH_ESCAPES`; `3.26.0` hardens TLS/RSA key opt-in). Validate dynamic table/column identifiers against an explicit allowlist and quote with `escapeId()` or backticks — never interpolate variables into SQL strings.
- **Guarded Reads & Mutations**: Include a `LIMIT` on non-aggregate top-level `SELECT` queries, enumerate explicit columns instead of `SELECT *`, and include a deterministic `WHERE` clause on every `UPDATE` and `DELETE`.
- **Single-Statement Scoping**: Keep queries to single statements unless executing an explicit migration script.
- **Execution Plan Verification**: Run `EXPLAIN` (or `EXPLAIN ANALYZE FORMAT=JSON` with `explain_json_format_version = 2`, available since MySQL `8.3`/`8.4`) before recommending index or rewrite changes. Note that `EXPLAIN ANALYZE` defaults to `FORMAT=TREE` and **executes the query**, so guard against running it on slow or mutating statements in production.

## 2. Connections & Transactions

- **Connection Pooling**: Reuse a shared pool (`pool_size = (max_connections - reserved_admin) / app_instances`) and release connections in `finally` blocks to prevent descriptor exhaustion.
- **Multiplexing Hygiene**: When routing through **ProxySQL**, avoid connection-pinning patterns (long transactions, temporary tables, `SET @var`, or unclosed client-cached prepared statements) that disable backend pool sharing.
- **Atomic Multi-Table Writes**: Wrap multi-statement/multi-table writes in explicit transactions (`BEGIN` / `COMMIT`) with `ROLLBACK` in every error handler.

## 3. Strict Schema Configurations & Migrations

- **Mode & Charset Enforcement**: Keep `STRICT_TRANS_TABLES` and `ONLY_FULL_GROUP_BY` enabled in `sql_mode` (fix `GROUP BY` queries rather than disabling strict modes). Standardize on `utf8mb4` (`utf8mb4_0900_ai_ci` on MySQL; `utf8mb4_uca1400_ai_ci` on MariaDB `11.4+`).
- **Online DDL & Guardrails**: Specify `ALGORITHM=INSTANT` or `ALGORITHM=INPLACE, LOCK=NONE` when altering live tables to prevent blocking writes, and set defensive `max_execution_time` and `innodb_lock_wait_timeout` bounds.
- **Foreign Keys**: Define explicit `FOREIGN KEY` constraints in `CREATE TABLE` unless targeting a sharded topology (e.g., Vitess/PlanetScale) where declarative FKs are intentionally disallowed.

## 4. Ecosystem & Performance Tuning

- **Hardware & Errors**: Align thread pool sizing with CPU core counts. On `ER_ACCESS_DENIED_ERROR` or connection drops, instruct the user to verify `.env` (`MYSQL_HOST`, `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`) without guessing database names.
- **Tool Routing**: Defer `mysql-mcp` tool/Code Mode workflows to `mysql-mcp`, InnoDB Cluster AdminAPI to `mysqlsh`, HA routing to `mysql-router`, and advanced multiplexing/rewrites to `proxysql`.

## 5. Security & Authentication

- **Authentication**: Mandate `caching_sha2_password` (`mysql_native_password` is disabled by default in `8.4` and removed in `9.0+`/`26.x`). Support zero-downtime credential rotation via dual passwords (`RETAIN CURRENT PASSWORD`).
- **Transport & Passwords**: Enforce TLS `1.3` (`require_secure_transport = ON`) and `component_validate_password` (`INSTALL COMPONENT 'file://component_validate_password'`, replacing the deprecated `validate_password` plugin).

## 6. Modern Data Types (`JSON` & `VECTOR`)

- **JSON Data**: Use native `JSON` columns with `JSON_EXTRACT` (`->` / `->>`) and multi-valued or functional indexes on hot paths instead of stringified `TEXT`/`VARCHAR`.
- **AI & Vector Workloads (Engine-Specific)**:
  - **MySQL Community (`9.0+` / `26.x`)**: Provides `VECTOR(N)` storage plus `STRING_TO_VECTOR()`, `VECTOR_TO_STRING()`, and `VECTOR_DIM()` (`VECTOR_DISTANCE()` / `DISTANCE()` and vector indexes require **MySQL HeatWave** or **Percona `9.7+`**).
  - **MariaDB (`11.8 LTS` / `12.x`)**: Provides open-source `VECTOR INDEX` (`mHNSW`) with `VEC_FromText()`, `VEC_DISTANCE_COSINE()`, and `VEC_DISTANCE_EUCLIDEAN()` (`VECTOR` columns cannot be primary or foreign keys).
