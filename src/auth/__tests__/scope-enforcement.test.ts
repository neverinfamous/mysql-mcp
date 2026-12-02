/**
 * mysql-mcp - SQL Target Extraction & Scope Enforcement Unit Tests
 */

import { describe, it, expect } from "vitest";
import { extractSqlTargets } from "../sql-target-extractor.js";
import { authorizeToolCallScope } from "../scope-enforcement.js";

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
});
