/**
 * mysql-mcp - SQL Target Extraction & Scope Enforcement Unit Tests
 */

import { describe, it, expect } from "vitest";
import { extractSqlTargets } from "../sql-target-extractor.js";
import {
  authorizeToolCallScope,
  authorizeResourceScope,
} from "../scope-enforcement.js";

describe("Round 3 Scope & Lexer Regressions", () => {
  it("distinguishes SQL arithmetic 1--1 from -- comments and parses MariaDB /*M! comments", () => {
    const arithTargets = extractSqlTargets("SELECT 1--1 FROM secret_tbl");
    expect(arithTargets.targets.some((t) => t.table === "secret_tbl")).toBe(true);

    const commentTargets = extractSqlTargets("SELECT 1 -- FROM secret_tbl");
    expect(commentTargets.targets.some((t) => t.table === "secret_tbl")).toBe(false);

    const mariaTargets = extractSqlTargets(
      "SELECT 1 /*M!50000 UNION SELECT * FROM secret_tbl */",
    );
    expect(mariaTargets.targets.some((t) => t.table === "secret_tbl")).toBe(true);
  });

  it("extracts targets from TABLE, EXPLAIN TABLE, DEFINER views/events, PROCEDURE, LOCK, and FLUSH", () => {
    expect(
      extractSqlTargets("SELECT 1 UNION DISTINCT TABLE secret_tbl").targets.some(
        (t) => t.table === "secret_tbl",
      ),
    ).toBe(true);
    expect(
      extractSqlTargets("EXPLAIN TABLE orders").targets.some(
        (t) => t.table === "orders",
      ),
    ).toBe(true);
    const viewTargets = extractSqlTargets(
      "CREATE DEFINER=`admin`@`%` SQL SECURITY DEFINER VIEW app_view AS SELECT * FROM users",
    );
    expect(viewTargets.targets.some((t) => t.table === "app_view")).toBe(true);
    expect(viewTargets.targets.some((t) => t.table === "users")).toBe(true);
    expect(
      extractSqlTargets(
        "CREATE DEFINER='admin'@'%' EVENT ev ON SCHEDULE EVERY 1 DAY DO DELETE FROM logs",
      ).targets.some((t) => t.table === "logs"),
    ).toBe(true);
    expect(
      extractSqlTargets("CREATE PROCEDURE p() SELECT * FROM audit_data").targets.some(
        (t) => t.table === "audit_data",
      ),
    ).toBe(true);
    expect(
      extractSqlTargets("LOCK TABLE orders WRITE").targets.some(
        (t) => t.table === "orders",
      ),
    ).toBe(true);
    expect(
      extractSqlTargets("FLUSH TABLES orders, items").targets.some(
        (t) => t.table === "orders",
      ),
    ).toBe(true);
  });

  it("unwraps JSON-stringified statements in tool scope checks", () => {
    const denied = authorizeToolCallScope(
      ["read", "write", "db:appdb"],
      "mysql_transaction_execute",
      { statements: JSON.stringify(["SELECT * FROM secretdb.users"]) },
      "appdb",
    );
    expect(denied.allowed).toBe(false);
  });

  it("enforces fail-closed resource scopes across operational and table resources", () => {
    expect(authorizeResourceScope(["read"], "mysql://processlist", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read"], "mysql://locks", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read"], "mysql://sysschema", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read"], "mysql://performance", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read"], "mysql://audit", "appdb").allowed).toBe(false);
    expect(authorizeResourceScope(["admin"], "mysql://audit", "appdb").allowed).toBe(true);

    expect(authorizeResourceScope(["db:appdb"], "mysql://capabilities").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://capabilities").allowed).toBe(true);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://pool").allowed).toBe(true);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://insights").allowed).toBe(true);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://tables", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://tables").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://table/orders", "appdb").allowed).toBe(true);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://table/orders").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://table/otherdb.orders", "appdb").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://processlist", "appdb").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://locks", "appdb").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://sysschema", "appdb").allowed).toBe(false);
    expect(authorizeResourceScope(["read", "db:appdb"], "mysql://performance", "appdb").allowed).toBe(false);
  });
});

describe("extractSqlTargets", () => {
  it("extracts targets past parenthesized derived tables in comma joins", () => {
    const res = extractSqlTargets(
      "SELECT * FROM (SELECT 1) a, secret_db.secrets",
    );
    expect(res.hasDynamicOrGlobal).toBe(false);
    expect(res.targets).toEqual([
      { database: "secret_db", table: "secrets" },
    ]);
  });

  it("extracts targets past LATERAL derived tables and column aliases", () => {
    const res = extractSqlTargets(
      "SELECT * FROM LATERAL (SELECT 1) AS dt(c1), secret_db.secrets",
    );
    expect(res.targets).toEqual([
      { database: "secret_db", table: "secrets" },
    ]);
  });

  it("extracts targets past PARTITION and index hint clauses in comma joins", () => {
    const res = extractSqlTargets(
      "SELECT * FROM allowed_db.pub PARTITION (p0), secret_db.secrets",
    );
    expect(res.targets).toEqual([
      { database: "allowed_db", table: "pub" },
      { database: "secret_db", table: "secrets" },
    ]);

    const idxRes = extractSqlTargets(
      "SELECT * FROM allowed_db.pub p USE INDEX FOR JOIN (idx1) IGNORE KEY (k1), secret_db.secrets",
    );
    expect(idxRes.targets).toEqual([
      { database: "allowed_db", table: "pub" },
      { database: "secret_db", table: "secrets" },
    ]);
  });

  it("extracts targets from INSERT/REPLACE without INTO and UPDATE with modifiers", () => {
    expect(
      extractSqlTargets("INSERT secret_db.secrets VALUES (1)").targets,
    ).toEqual([{ database: "secret_db", table: "secrets" }]);

    expect(
      extractSqlTargets("INSERT IGNORE secret_db.secrets VALUES (1)").targets,
    ).toEqual([{ database: "secret_db", table: "secrets" }]);

    expect(
      extractSqlTargets("REPLACE DELAYED secret_db.secrets VALUES (1)").targets,
    ).toEqual([{ database: "secret_db", table: "secrets" }]);

    expect(
      extractSqlTargets("UPDATE IGNORE secret_db.secrets SET x = 1").targets,
    ).toEqual([{ database: "secret_db", table: "secrets" }]);

    expect(
      extractSqlTargets(
        "UPDATE LOW_PRIORITY allowed_db.pub, secret_db.secrets SET x = 1",
      ).targets,
    ).toEqual([
      { database: "allowed_db", table: "pub" },
      { database: "secret_db", table: "secrets" },
    ]);
  });

  it("does not treat ON DUPLICATE KEY UPDATE columns as table targets", () => {
    const res = extractSqlTargets(
      "INSERT INTO allowed_db.pub (id, name) VALUES (1, 'a') ON DUPLICATE KEY UPDATE name = 'b'",
    );
    expect(res.targets).toEqual([{ database: "allowed_db", table: "pub" }]);
  });
});

describe("authorizeToolCallScope", () => {
  it("blocks derived-table comma joins crossing into restricted database", () => {
    const res = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_read_query",
      { query: "SELECT * FROM (SELECT 1) a, secret_db.secrets" },
      "allowed_db",
    );
    expect(res.allowed).toBe(false);
    expect(res.requiredScope).toBe("table:secret_db:secrets");
  });

  it("blocks PARTITION/index-hint comma joins crossing into restricted database", () => {
    const res = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_read_query",
      {
        query:
          "SELECT * FROM allowed_db.pub PARTITION (p0) USE INDEX (i1), secret_db.secrets",
      },
      "allowed_db",
    );
    expect(res.allowed).toBe(false);
    expect(res.requiredScope).toBe("table:secret_db:secrets");
  });

  it("blocks INSERT without INTO and UPDATE IGNORE into restricted database", () => {
    const ins = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_write_query",
      { query: "INSERT secret_db.secrets VALUES (1)" },
      "allowed_db",
    );
    expect(ins.allowed).toBe(false);
    expect(ins.requiredScope).toBe("table:secret_db:secrets");

    const upd = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_write_query",
      { query: "UPDATE IGNORE secret_db.secrets SET x = 1" },
      "allowed_db",
    );
    expect(upd.allowed).toBe(false);
    expect(upd.requiredScope).toBe("table:secret_db:secrets");
  });

  it("allows table-scoped INSERT with ON DUPLICATE KEY UPDATE", () => {
    const res = authorizeToolCallScope(
      ["write", "table:allowed_db:pub"],
      "mysql_write_query",
      {
        query:
          "INSERT INTO allowed_db.pub (id, name) VALUES (1, 'a') ON DUPLICATE KEY UPDATE name = 'b'",
      },
      "allowed_db",
    );
    expect(res.allowed).toBe(true);
  });

  it("blocks zero-whitespace backtick/paren delimiters and DDL index/rename targets across databases", () => {
    const subq = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_read_query",
      { query: "SELECT * FROM(SELECT * FROM secret_db.secrets)t" },
      "allowed_db",
    );
    expect(subq.allowed).toBe(false);
    expect(subq.requiredScope).toBe("table:secret_db:secrets");

    const idx = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_write_query",
      { ddlQuery: "CREATE INDEX idx_s ON`secret_db`.`secrets`(id)" },
      "allowed_db",
    );
    expect(idx.allowed).toBe(false);

    const ren = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_write_query",
      { statements: ["RENAME TABLE allowed_db.pub TO secret_db.moved"] },
      "allowed_db",
    );
    expect(ren.allowed).toBe(false);
  });

  it("enforces database scopes across object args, view/trigger bodies, and sensitive tables", () => {
    const viewRes = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_create_view",
      {
        name: "allowed_db.v_leak",
        definition: "SELECT * FROM secret_db.credentials",
      },
      "allowed_db",
    );
    expect(viewRes.allowed).toBe(false);
    expect(viewRes.requiredScope).toBe("table:secret_db:credentials");

    const trigRes = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_create_trigger",
      {
        name: "secret_db.tr_exfil",
        table: "allowed_db.pub",
        body: "BEGIN SELECT * FROM secret_db.audit; END",
      },
      "allowed_db",
    );
    expect(trigRes.allowed).toBe(false);

    const sensRes = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_security_sensitive_tables",
      { table: "`secret_db`" },
      "allowed_db",
    );
    expect(sensRes.allowed).toBe(false);
    expect(sensRes.requiredScope).toBe("db:secret_db");
  });

  it("extracts SHOW CREATE PROCEDURE/FUNCTION targets and fails closed on global SHOW statements", () => {
    const procDenied = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_read_query",
      { query: "SHOW CREATE PROCEDURE secret_db.proc_secret" },
      "allowed_db",
    );
    expect(procDenied.allowed).toBe(false);
    expect(procDenied.requiredScope).toBe("db:secret_db");

    const fnAllowed = authorizeToolCallScope(
      ["read", "db:allowed_db"],
      "mysql_read_query",
      { query: "SHOW CREATE FUNCTION allowed_db.fn_ok" },
      "allowed_db",
    );
    expect(fnAllowed.allowed).toBe(true);

    for (const stmt of [
      "SHOW DATABASES",
      "SHOW PROCESSLIST",
      "SHOW PROCEDURE STATUS",
      "SHOW GRANTS FOR 'admin'@'%'",
      "GRANT SELECT ON allowed_db.pub TO 'u'@'%'",
      "CREATE USER 'u'@'%'",
      "SET GLOBAL max_connections = 100",
    ]) {
      const denied = authorizeToolCallScope(
        ["read", "write", "db:allowed_db"],
        "mysql_write_query",
        { query: stmt },
        "allowed_db",
      );
      expect(denied.allowed).toBe(false);
      expect(denied.requiredScope).toBe("admin");
    }

    for (const stmt of ["SHOW CREATE TRIGGER tr_foo", "SHOW CREATE EVENT ev_foo"]) {
      const deniedWrongDb = authorizeToolCallScope(
        ["read", "db:other_db"],
        "mysql_read_query",
        { query: stmt },
        "allowed_db",
      );
      expect(deniedWrongDb.allowed).toBe(false);
      expect(deniedWrongDb.requiredScope).toBe("db:allowed_db");

      const deniedNoDefault = authorizeToolCallScope(
        ["read", "db:other_db"],
        "mysql_read_query",
        { query: stmt },
        undefined,
      );
      expect(deniedNoDefault.allowed).toBe(false);
    }
  });

  it("extracts ALTER TABLE ... RENAME target without TO/AS keyword", () => {
    const res = authorizeToolCallScope(
      ["write", "db:allowed_db"],
      "mysql_write_query",
      { ddlQuery: "ALTER TABLE allowed_db.pub RENAME secret_db.moved" },
      "allowed_db",
    );
    expect(res.allowed).toBe(false);
    expect(res.requiredScope).toBe("table:secret_db:moved");
  });
});
