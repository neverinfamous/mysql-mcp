import { describe, it, expect, vi } from "vitest";
import { extractSqlTargets } from "../auth/sql-target-extractor.js";
import { MySQLAdapter } from "../adapters/mysql/mysql-adapter/index.js";
import { ConnectionPool } from "../pool/connection-pool.js";
import { createCreateTriggerTool } from "../adapters/mysql/tools/schema/triggers.js";
import {
  createEventCreateTool,
  createEventAlterTool,
} from "../adapters/mysql/tools/events/manage.js";
import { createSecuritySensitiveTablesTool } from "../adapters/mysql/tools/security/sensitive-tables.js";
import { CodeModeSecurityManager } from "../codemode/security.js";
import { JsonExtractSchema } from "../adapters/mysql/schemas/json/extract.js";
import { createRegressionTool } from "../adapters/mysql/tools/stats/comparative/regression.js";
import {
  createMockMySQLAdapter,
  createMockPoolConnection,
  createMockQueryResult,
  createMockRequestContext,
} from "./mocks/index.js";

describe("Audit Pass 5 Regressions", () => {
  it("extracts leading bare table references inside parenthesized FROM / JOIN groups", () => {
    const single = extractSqlTargets("SELECT * FROM (db2.secret)");
    expect(single.targets).toEqual([{ database: "db2", table: "secret" }]);

    const commaList = extractSqlTargets("SELECT * FROM (db2.secret, db1.t1)");
    expect(commaList.targets).toEqual([
      { database: "db2", table: "secret" },
      { database: "db1", table: "t1" },
    ]);

    const joined = extractSqlTargets(
      "SELECT * FROM db1.t1 JOIN (db2.secret JOIN db1.t3 ON 1=1) ON 1=1",
    );
    expect(joined.targets).toEqual([
      { database: "db1", table: "t1" },
      { database: "db2", table: "secret" },
      { database: "db1", table: "t3" },
    ]);
  });

  it("releases transaction connections via pool.releaseConnection on commit/rollback", async () => {
    const adapter = new MySQLAdapter();
    const pool = new ConnectionPool({
      host: "127.0.0.1",
      port: 3306,
      user: "root",
      password: "",
      database: "testdb",
    });
    const mockConn = createMockPoolConnection();
    const getConnSpy = vi
      .spyOn(pool, "getConnection")
      .mockResolvedValue(mockConn);
    const releaseConnSpy = vi.spyOn(pool, "releaseConnection");
    vi.spyOn(adapter, "ensureConnection").mockResolvedValue(undefined);
    adapter.pool = pool;

    const txId = await adapter.beginTransaction();
    await adapter.commitTransaction(txId);

    expect(getConnSpy).toHaveBeenCalledTimes(1);
    expect(releaseConnSpy).toHaveBeenCalledTimes(1);
    expect(mockConn.release).toHaveBeenCalledTimes(1);
    expect(pool.getStats().active).toBe(0);
  });

  it("validates trigger and event SQL bodies with validateSqlSafety", async () => {
    const mockAdapter = createMockMySQLAdapter();
    mockAdapter.executeQuery
      .mockResolvedValueOnce(createMockQueryResult([{ TABLE_NAME: "users" }]))
      .mockResolvedValue(createMockQueryResult([]));

    const triggerTool = createCreateTriggerTool(mockAdapter);
    const triggerRes = await triggerTool.handler(
      {
        name: "bad_trig",
        table: "users",
        timing: "AFTER",
        event: "INSERT",
        body: "SET NEW.x = 1 INTO OUTFILE '/tmp/pwn'",
      },
      createMockRequestContext(),
    );
    expect(triggerRes).toMatchObject({ success: false });

    const createEventTool = createEventCreateTool(mockAdapter);
    const eventCreateRes = await createEventTool.handler(
      {
        name: "bad_evt",
        schedule: "EVERY 1 DAY",
        body: "SELECT 1; DROP TABLE users",
      },
      createMockRequestContext(),
    );
    expect(createEventTool.name).toBe("mysql_event_create");
    expect(eventCreateRes).toMatchObject({ success: false });

    const alterEventTool = createEventAlterTool(mockAdapter);
    const eventAlterRes = await alterEventTool.handler(
      {
        name: "evt1",
        body: "SELECT 1; DROP TABLE users",
      },
      createMockRequestContext(),
    );
    expect(eventAlterRes).toMatchObject({ success: false });
  });

  it("escapes LIKE wildcards in mysql_security_sensitive_tables patterns", async () => {
    const mockAdapter = createMockMySQLAdapter();
    mockAdapter.rawQuery
      .mockResolvedValueOnce(createMockQueryResult([{ SCHEMA_NAME: "app_db" }]))
      .mockResolvedValueOnce(createMockQueryResult([]));

    const tool = createSecuritySensitiveTablesTool(mockAdapter);
    const res = await tool.handler(
      { schema: "app_db", patterns: ["%user_key\\"] },
      createMockRequestContext(),
    );
    expect(res).toMatchObject({ success: true });
    expect(mockAdapter.rawQuery).toHaveBeenCalledTimes(2);
    const sqlArg = mockAdapter.rawQuery.mock.calls[1]?.[0];
    expect(sqlArg).toContain("\\\\%user\\\\_key\\\\\\\\");
  });

  it("allows string arrays with 'proto' while blocking ObjectPrototype destructuring in codemode", () => {
    const sec = new CodeModeSecurityManager();
    expect(sec.validateCode('const cols = ["protocol", "host"]; cols').valid).toBe(
      true,
    );
    expect(
      sec.validateCode('const r = await mysql.core.readQuery("SELECT \'[protocol]\'"); r')
        .valid,
    ).toBe(true);
    expect(sec.validateCode("const { getPrototypeOf } = Object;").valid).toBe(
      false,
    );
  });

  it("rejects invalid column markers in preprocessJsonColumnParams instead of stringifying", () => {
    expect(() =>
      JsonExtractSchema.parse({
        table: "docs",
        column: "data",
        path: "$.name",
        rowId: 1,
        idColumn: "id; DROP TABLE users--",
      }),
    ).toThrow();
  });

  it("filters NULL x/y rows in mysql_stats_regression", async () => {
    const mockAdapter = createMockMySQLAdapter();
    mockAdapter.executeReadQuery
      .mockResolvedValueOnce(createMockQueryResult([{ "1": 1 }]))
      .mockResolvedValueOnce(
        createMockQueryResult([
          { COLUMN_NAME: "x", DATA_TYPE: "double" },
          { COLUMN_NAME: "y", DATA_TYPE: "double" },
        ]),
      )
      .mockResolvedValueOnce(
        createMockQueryResult([
          {
            n: 3,
            avg_x: 2,
            avg_y: 4,
            sum_x2: 14,
            sum_y2: 56,
            sum_xy: 28,
            sum_x: 6,
            sum_y: 12,
          },
        ]),
      );

    const tool = createRegressionTool(mockAdapter);
    const res = await tool.handler(
      { table: "metrics", xColumn: "x", yColumn: "y" },
      createMockRequestContext(),
    );
    expect(res).toMatchObject({ success: true });
    const statsSql = mockAdapter.executeReadQuery.mock.calls[2]?.[0];
    expect(statsSql).toContain("`x` IS NOT NULL AND `y` IS NOT NULL");
  });
});
