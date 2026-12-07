---
name: mysqlsh
compatibility: "MySQL Shell (mysqlsh) >= 26.10.0 (single-version model; compatible with MySQL 8.4 LTS, 9.7 LTS, and 26.10+)"
metadata:
  version: "2.1.0"
  tags: "agent-skill"
description: |
  Production standards for MySQL Shell (mysqlsh), the advanced client and automation tool for MySQL.
  Use when configuring or troubleshooting AdminAPI (InnoDB Cluster management), Routing Guidelines, parallel dump/load utilities, upgrade checks, or scripting automation.
  Triggers on: "MySQL Shell", "mysqlsh", "AdminAPI", "util.dumpInstance", "util.loadDump", "util.checkForServerUpgrade", "InnoDB Cluster", "routingGuidelines".
  Do NOT use for basic MySQL queries or schema design (`mysql`), Router/ProxySQL routing, Docker stack teardown (`mysql-mcp-infrastructure`), or PostgreSQL/SQLite.
---

# MySQL Shell (mysqlsh) Production Standards

MySQL Shell (`26.10.0` single-version model) is the supported interface for InnoDB Cluster / ClusterSet / ReplicaSet AdminAPI management and high-throughput `util.*` dump/load workflows.

> [!CAUTION]
> **HITL GATE**: Obtain explicit user confirmation before running destructive or topology-changing AdminAPI mutations (`cluster.removeInstance`, `cluster.setPrimaryInstance`, `cluster.switchToMultiPrimaryMode`, `cluster.dissolve`, `cluster.forceQuorumUsingPartitionOf`, `clusterSet.forcePrimaryCluster`, `clusterSet.removeCluster`, `dba.rebootClusterFromCompleteOutage`, `dba.upgradeMetadata`) or live `util.loadDump` runs (`skipBinlog: true`, `resetProgress: true`, `dropExistingObjects: true`, `updateGtidSet: "replace"`), unless covered by a pre-approved execution plan.

## 1. When to Load & Execution Modes

Load when bootstrapping or repairing InnoDB Clusters, running `util.*` parallel dumps/loads, or checking upgrade compatibility.

| Mode | Activate | Use Case |
|---|---|---|
| SQL (`\sql`) | `--sql` | Ad-hoc querying only |
| JavaScript (`\js`) | `--js` | AdminAPI, automation, `util.*` functions |
| Python (`\py`) | `--py` | AdminAPI, automation, `util.*` functions |

## 2. AdminAPI & InnoDB Cluster Management

Use the `dba` global object (AdminAPI) to deploy and manage InnoDB Cluster, ClusterSet, and ReplicaSet topologies:

- Run `dba.configureInstance('user@host:3306')` before adding a node to validate prerequisites (Performance Schema, InnoDB, `server_id`).
- Create a dedicated cluster admin account (`clusterAdmin` or `cluster.setupAdminAccount()`), deploy an odd number of nodes (minimum 3) across fault domains using stable DNS/`/etc/hosts` names, and reserve `dba.deploySandboxInstance()` strictly for local testing.
- Use `communicationStack: "MYSQL"` (modern default over `"XCOM"`), manage read replicas via `cluster.addReplicaInstance()`, configure dynamic routing via `cluster.routingGuidelines()` / `importRoutingGuideline()` / `setRoutingOption()`, and run `dba.upgradeMetadata()` after Shell/server upgrades.

```javascript
dba.configureInstance('admin@node1:3306')
var cluster = dba.createCluster('myCluster', {communicationStack: 'MYSQL'})
cluster.addInstance('admin@node2:3306')
cluster.addInstance('admin@node3:3306')
cluster.status()
```

| Method | Purpose |
|---|---|
| `dba.createCluster()` / `dba.getCluster()` | Create or attach to an InnoDB Cluster |
| `cluster.addInstance()` / `addReplicaInstance()` | Add voting member or read replica |
| `cluster.removeInstance()` / `cluster.dissolve()` | Remove member or tear down cluster |
| `cluster.setPrimaryInstance()` / `rescan()` | Elect primary or rescan topology |
| `cluster.routingGuidelines()` / `setRoutingOption()` | Configure dynamic MySQL Router rules |
| `dba.createClusterSet()` / `dba.upgradeMetadata()` | Multi-region ClusterSet / metadata upgrade |

## 3. Dump & Load Utilities (`util.*`)

- **Dump Options**: Match `threads: N` to CPU cores, keep `compression: "zstd"` and `consistent: true`, and rely on `chunking: true` (`bytesPerChunk: "64M"`). Large tables require Primary Keys for parallel chunking (tables without suitable indexes fall back to single-file dumps). Supports cloud destinations (`s3BucketName`, `ociParManifest`, Azure).
- **Load Options**: Use `{dryRun: true}` before large imports; set `deferTableIndexes: "all"`, `analyzeTables: "on"`, and `maxRate` when throttling I/O. Omit `progressFile` unless overriding the default per-server file (`load-progress.<server_uuid>.json` inside the dump directory, avoiding shared `/tmp` collisions). Use `ignoreExistingObjects` / `dropExistingObjects` / `updateGtidSet` intentionally.
- **Binlog Warning**: Restrict `skipBinlog: true` strictly to standalone, non-replicated instances with `SUPER`/`BINLOG_ADMIN` — disabling binlogs on a cluster or replicated primary breaks GTID consistency across replicas.

```javascript
util.dumpInstance("/backup/dir", {threads: 16, compression: "zstd", consistent: true})
util.loadDump("/backup/dir", {threads: 16, deferTableIndexes: "all", dryRun: true})
```

## 4. Upgrade Checker

```javascript
util.checkForServerUpgrade('user@host', {targetVersion: "26.10.0", outputFormat: "JSON"})
```

Run on a replica first to inspect **Errors**, **Warnings**, and **Notices**. Accepts `configPath` for offline `my.cnf` checks, but cannot analyze servers newer than the `mysqlsh` binary or downgrade paths.

## 5. Scripting, Credentials & MCP Configuration

- Wrap `--file` scripts in `try-catch` / `try-except` and read CLI args via `os.argv` (JS) or `sys.argv` (Python): `mysqlsh --js --file=migrate.js -- --target prod`.
- Never pass plaintext secrets via `--password=<secret>` or `user:pass@host` URIs (they leak into shell history and `ps`). Use interactive `-p`, `--passwords-from-stdin`, `credentialStore`, or `mysql_config_editor` (`~/.mylogin.cnf` with `chmod 600`; isolate state with `MYSQLSH_USER_CONFIG_HOME` when needed).

```bash
MYSQLSH_PATH=/usr/bin/mysqlsh
MYSQLSH_WORK_DIR=/tmp/mysql-dumps
MYSQLSH_TIMEOUT=300000
# Optional container/host overrides: MYSQLSH_DOCKER_CONTAINER, MYSQLSH_SCRATCH_DIR, MYSQLSH_HOST, MYSQLSH_PORT, MYSQLSH_XPORT
```

## 6. Troubleshooting & Related Skills

| Symptom | Cause | Fix |
|---|---|---|
| `mysqlsh not found` | Binary not in `PATH` | Set `MYSQLSH_PATH` |
| Timeout / permission error | Large dump or unwritable `MYSQLSH_WORK_DIR` | Raise `MYSQLSH_TIMEOUT`; verify dir permissions |
| Load fails mid-way | Disk/schema error | Fix target DB schema and resume with the same progress file |

> [!CAUTION]
> Do not modify dump files if you intend to resume a load; fix the target DB schema and resume with the same progress file, or restart with `resetProgress: true`.

See `mysql-router` (Routing Guidelines & bootstrap), `proxysql`, and `mysql-mcp-infrastructure` (`cluster-healer`), plus `datadog` (`mysql_mcp.shell.status`).
