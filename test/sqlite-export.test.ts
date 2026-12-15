import { existsSync, readFileSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { exportDatabase } from "../src/export.ts";
import { HOSTILE_LABEL, sqliteFixture } from "./helpers.ts";

function fixture(): { path: string; file: string } {
  const { path, dispose } = sqliteFixture();
  onTestFinished(dispose);
  return { path, file: `${path}.sql` };
}

describe("SQLite export", () => {
  it("restores the schema and data before enabling triggers", async () => {
    const { path, file } = fixture();
    using source = new DatabaseSync(path);
    source.exec(`
      CREATE TABLE "a""b" (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        "select" TEXT,
        chars INTEGER AS (length("select")) STORED,
        twice INTEGER AS (2 * chars) VIRTUAL
      );
      CREATE TABLE log (event TEXT);
      CREATE TRIGGER record_insert AFTER INSERT ON "a""b" BEGIN
        INSERT INTO log VALUES (new."select");
      END;
      INSERT INTO "a""b" ("select") VALUES ('it''s here'), ('deleted');
      DELETE FROM "a""b" WHERE id = 2;
      ANALYZE;
    `);
    const result = await exportDatabase(path, { file });
    expect(result).toEqual({ file, bytes: statSync(file).size });
    using restored = new DatabaseSync(":memory:");
    restored.exec(readFileSync(file, "utf8"));
    expect(restored.prepare('SELECT * FROM "a""b"').all()).toEqual([
      { id: 1, select: "it's here", chars: 9, twice: 18 },
    ]);
    expect(
      restored.prepare('INSERT INTO "a""b" ("select") VALUES (?)').run("new").lastInsertRowid,
    ).toBe(3);
    expect(restored.prepare("SELECT event FROM log ORDER BY rowid").all()).toEqual([
      { event: "it's here" },
      { event: "deleted" },
      { event: "new" },
    ]);
    expect(restored.prepare("SELECT name FROM owned WHERE id = 3").get()).toEqual({
      name: "Linus",
    });
    expect(restored.prepare("SELECT label FROM items WHERE id = 3").get()).toEqual({
      label: HOSTILE_LABEL,
    });
    expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => restored.exec("INSERT INTO items (label) VALUES ('a')")).toThrow(/unique/iu);
  });

  it("keeps the semicolon out of a view's trailing line comment", async () => {
    const { path, file } = fixture();
    using source = new DatabaseSync(path);
    source.exec(`
      CREATE VIEW answer AS SELECT 42 AS n -- the short version
      ;
      CREATE VIEW doubled AS SELECT n * 2 AS n FROM answer;
    `);
    await exportDatabase(path, { file });
    using restored = new DatabaseSync(":memory:");
    restored.exec(readFileSync(file, "utf8"));
    expect(restored.prepare("SELECT n FROM doubled").get()).toEqual({ n: 84 });
  });

  it("preserves storage classes, embedded NULs, rowids and committed WAL data", async () => {
    const { path, file } = fixture();
    using source = new DatabaseSync(path);
    source.exec(`
      PRAGMA journal_mode=WAL;
      CREATE TABLE values_by_key (key TEXT PRIMARY KEY, value) WITHOUT ROWID;
      INSERT INTO values_by_key VALUES
        ('text', 'before' || char(0) || 'after'), ('bytes', CAST(X'ff80' AS TEXT)),
        ('blob', X''), ('null', NULL), ('real', 1.0), ('inf', -1e999);
      CREATE TABLE aliases (rowid TEXT, "quoted""name" TEXT);
      INSERT INTO aliases (_rowid_, rowid, "quoted""name") VALUES (42, 'abc', 'xyz');
      BEGIN;
      DELETE FROM values_by_key;
    `);
    await exportDatabase(path, { file });
    using restored = new DatabaseSync(":memory:");
    restored.exec(readFileSync(file, "utf8"));
    expect(restored.prepare("SELECT _rowid_ AS id, * FROM aliases").get()).toEqual({
      id: 42,
      rowid: "abc",
      'quoted"name': "xyz",
    });
    const values = `SELECT key, typeof(value) AS type, hex(value) AS bytes FROM values_by_key ORDER BY key`;
    source.exec("ROLLBACK");
    expect(restored.prepare(values).all()).toEqual(source.prepare(values).all());
    const item = restored.prepare("SELECT big, data FROM items WHERE id = 1");
    item.setReadBigInts(true);
    expect(item.get()).toEqual({ big: 9_007_199_254_740_993n, data: Uint8Array.of(0, 255) });
  });

  it("restores finite REALs exactly, including values next to powers of two", async () => {
    const { path, file } = fixture();
    using source = new DatabaseSync(path);
    source.exec("CREATE TABLE measurements (value)");
    const insert = source.prepare("INSERT INTO measurements VALUES (?)");
    const values = [
      4.197293416361744e259,
      Number.MAX_VALUE,
      Number.MIN_VALUE,
      -0.1,
      1.5,
      2 ** 53,
      -(2 ** 32),
    ];
    for (const value of values) insert.run(value);
    await exportDatabase(path, { file });
    using restored = new DatabaseSync(":memory:");
    restored.exec(readFileSync(file, "utf8"));
    const rows = restored
      .prepare("SELECT value, typeof(value) AS type FROM measurements ORDER BY rowid")
      .all();
    expect(rows).toEqual(values.map((value) => ({ value, type: "real" })));
  });

  it("does not leave a partial dump of a virtual table or its shadow tables", async () => {
    const { path, file } = fixture();
    using source = new DatabaseSync(path);
    source.exec("CREATE VIRTUAL TABLE search USING fts5(body)");
    await expect(exportDatabase(path, { file })).rejects.toMatchObject({ code: "unsupported" });
    expect(existsSync(file)).toBe(false);
  });

  it("never creates the source file for a missing database", async () => {
    const { path, file } = fixture();
    const missing = `${path}.missing.db`;
    await expect(exportDatabase(missing, { file })).rejects.toMatchObject({ code: "config" });
    expect(existsSync(missing)).toBe(false);
    expect(existsSync(file)).toBe(false);
  });

  it("refuses a directory path and an unsupported engine before writing", async () => {
    const { path, file } = fixture();
    await expect(exportDatabase(path, { file: `${file}/` })).rejects.toMatchObject({
      code: "config",
    });
    await expect(exportDatabase("postgres://localhost/shop", { file })).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(file)).toBe(false);
  });

  it("does not publish a dump after cancellation", async () => {
    const { path, file } = fixture();
    const signal = AbortSignal.abort();
    await expect(exportDatabase(path, { file, signal })).rejects.toThrow();
    expect(existsSync(file)).toBe(false);
  });
});
