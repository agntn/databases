import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { DatabasesError } from "../src/core/errors.ts";
import { guardReads, prepareOne } from "../src/core/policy.ts";

let db: DatabaseSync;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE t (a, b); INSERT INTO t VALUES (1, 2); CREATE VIRTUAL TABLE f USING fts5(x);",
  );
  guardReads(db);
});

afterEach(() => {
  db.close();
});

/**
 * The code a statement fails with, or `ok`.
 */
function verdict(sql: string): string {
  try {
    prepareOne(db, sql, "read");
    return "ok";
  } catch (error) {
    return error instanceof DatabasesError ? error.code : "other";
  }
}

describe("the SQLite read guard", () => {
  it.each([
    "SELECT * FROM t",
    "WITH x AS (SELECT a FROM t) SELECT * FROM x",
    "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 5) SELECT * FROM c",
    "SELECT json_object('a', 1), lower('X'), count(*) FROM t",
    "PRAGMA table_info(t)",
    "SELECT * FROM pragma_table_info('t')",
    "PRAGMA user_version",
    "PRAGMA journal_mode",
    "PRAGMA integrity_check",
    "PRAGMA synchronous",
    "PRAGMA data_version",
    "PRAGMA main.busy_timeout",
    "SELECT * FROM f WHERE f MATCH 'x'",
    "EXPLAIN QUERY PLAN SELECT * FROM t",
    "SELECT 1;",
    "SELECT 1; -- trailing note",
    "SELECT 1; /* note */ ;",
  ])("lets %s through", (sql) => {
    expect(verdict(sql)).toBe("ok");
  });

  it.each([
    "INSERT INTO t VALUES (3, 4)",
    "UPDATE t SET a = 0",
    "DELETE FROM t",
    "REPLACE INTO t VALUES (1, 1)",
    "WITH x AS (SELECT 1) DELETE FROM t",
    "CREATE TABLE u (a)",
    "CREATE TEMP TABLE u (a)",
    "DROP TABLE t",
    "ALTER TABLE t ADD COLUMN c",
    "CREATE INDEX i ON t (a)",
    "ATTACH 'other.db' AS o",
    "DETACH main",
    "PRAGMA user_version = 5",
    "PRAGMA journal_mode = wal",
    "PRAGMA writable_schema = 1",
    "PRAGMA foreign_keys = off",
    "PRAGMA synchronous = OFF",
    "PRAGMA busy_timeout(5000)",
    "PRAGMA optimize",
    "PRAGMA wal_checkpoint",
    "PRAGMA incremental_vacuum",
    "PRAGMA shrink_memory",
    "BEGIN",
    "SAVEPOINT s",
    "VACUUM",
    "VACUUM INTO '/tmp/copy.db'",
    "/* note */ vacuum main into 'copy.db'",
    "ANALYZE",
    "REINDEX",
    "SELECT load_extension('evil')",
    "EXPLAIN QUERY PLAN DELETE FROM t",
    "INSERT INTO f VALUES ('x')",
  ])("refuses %s", (sql) => {
    expect(verdict(sql)).toBe("refused");
  });

  it.each([
    "SELECT 1; DELETE FROM t",
    "SELECT 1; SELECT 2",
    "SELECT 1; -- c\nDELETE FROM t",
    "SELECT 1; /* c */ DELETE FROM t",
    "SELECT ';'; DELETE FROM t",
  ])("refuses a second statement in %j", (sql) => {
    expect(verdict(sql)).toBe("refused");
  });

  it("lets a local table shadow the optimize pragma", () => {
    using local = new DatabaseSync(":memory:");
    local.exec("CREATE TABLE pragma_optimize (x); INSERT INTO pragma_optimize VALUES (42)");
    guardReads(local);
    expect(prepareOne(local, "SELECT x FROM pragma_optimize", "read").get()?.x).toBe(42);
  });

  it("reads every bare pragma but the ones that act anyway", () => {
    const acting = [
      "case_sensitive_like",
      "incremental_vacuum",
      "optimize",
      "shrink_memory",
      "wal_checkpoint",
    ];
    const names = new DatabaseSync(":memory:").prepare("PRAGMA pragma_list").all();
    const refused = names
      .map((row) => String(row.name))
      .filter((name) => verdict(`PRAGMA ${name}`) !== "ok");
    expect(refused).toEqual(acting);
  });

  it("reports SQL the engine can't read as a query error", () => {
    expect(verdict("SELEC 1")).toBe("query");
    expect(verdict("SELECT * FROM missing")).toBe("query");
    expect(verdict("   ")).toBe("query");
  });

  it("reads a block comment with dashes inside as a comment", () => {
    expect(verdict("/* -- c */ SELECT * FROM t")).toBe("ok");
    expect(verdict("/* -- c */ VACUUM")).toBe("refused");
    expect(verdict("SELECT 1; /* -- c */ DELETE FROM t")).toBe("refused");
  });

  it.each(["", "   ", "-- only a comment", "/* c */ ;", " ; ; ", "/* -- c */"])(
    "has no statement to run in %j",
    (sql) => {
      expect(() => prepareOne(db, sql, "read")).toThrow("No statement to run");
      expect(() => prepareOne(db, sql, "write")).toThrow("No statement to run");
    },
  );

  it("leaves writes alone in write mode but still takes one statement", () => {
    const writer = new DatabaseSync(":memory:");
    writer.exec("CREATE TABLE t (a)");
    expect(() => prepareOne(writer, "INSERT INTO t VALUES (1)", "write")).not.toThrow();
    expect(() => prepareOne(writer, "INSERT INTO t VALUES (1); DROP TABLE t", "write")).toThrow(
      /one statement per call/u,
    );
    writer.close();
  });
});
