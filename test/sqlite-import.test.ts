import { existsSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { exportDatabase } from "../src/export.ts";
import { importDatabase } from "../src/import.ts";
import { readDirect, sqliteFixture } from "./helpers.ts";

function fixture(): { path: string; file: string } {
  const { path, dispose } = sqliteFixture();
  onTestFinished(dispose);
  return { path, file: `${path}.sql` };
}

describe("SQLite import", () => {
  it("rejects missing, empty and binary inputs before opening a destination", async () => {
    const { path, file } = fixture();
    const target = `${path}.new.db`;
    await expect(importDatabase(target, { file })).rejects.toMatchObject({ code: "config" });
    writeFileSync(file, "");
    await expect(importDatabase(target, { file })).rejects.toMatchObject({ code: "config" });
    await expect(importDatabase(target, { file: path })).rejects.toThrow(/export first/iu);
    await expect(importDatabase("postgres://localhost/shop", { file })).rejects.toMatchObject({
      code: "unsupported",
    });
    expect(existsSync(target)).toBe(false);
  });

  it("restores an export into a new UTF-16 database with child rows before their parents", async () => {
    const { path, file } = fixture();
    const source = `${path}.source.db`;
    const target = `${path}.restored.db`;
    using db = new DatabaseSync(source);
    db.exec(`
      PRAGMA encoding='UTF-16le';
      CREATE TABLE parent(id INTEGER PRIMARY KEY, label TEXT);
      CREATE TABLE child(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent(id), data BLOB);
      INSERT INTO parent VALUES (1, 'Łódź');
      INSERT INTO child VALUES (42, 1, X'00FF');
      CREATE VIEW joined AS SELECT child.id, label, data FROM child JOIN parent ON parent.id = parent_id;
    `);
    await exportDatabase(source, { file });
    await expect(importDatabase("d1:shop", { file })).rejects.toMatchObject({
      code: "unsupported",
      provider: "d1",
    });
    await expect(importDatabase(path, { file })).rejects.toThrow(/different text encodings/iu);
    expect(readDirect(path, "SELECT name FROM sqlite_schema WHERE name = 'parent'")).toEqual([]);
    expect(await importDatabase(target, { file })).toEqual({ file, bytes: statSync(file).size });
    expect(readDirect(target, "PRAGMA encoding")).toEqual([{ encoding: "UTF-16le" }]);
    expect(readDirect(target, "SELECT * FROM joined")).toEqual([
      { id: 42, label: "Łódź", data: Uint8Array.of(0, 255) },
    ]);
    expect(readDirect(target, "PRAGMA foreign_key_check")).toEqual([]);
  });

  it("keeps semicolons and transaction words inside triggers, comments and strings", async () => {
    const { path, file } = fixture();
    writeFileSync(
      file,
      `
      -- COMMIT;
      BEGIN /* ; */ IMMEDIATE TRANSACTION;
      CREATE TABLE log (event TEXT);
      CREATE TRIGGER record_insert AFTER INSERT ON owners BEGIN
        INSERT INTO log VALUES ('it''s a; BEGIN;
COMMIT;');
        INSERT INTO log VALUES (new.name);
      END;
      INSERT INTO owners VALUES (3, 'Żaneta');
      END TRANSACTION; -- ROLLBACK;
    `,
    );
    await importDatabase(path, { file });
    expect(readDirect(path, "SELECT event FROM log ORDER BY rowid")).toEqual([
      { event: "it's a; BEGIN;\nCOMMIT;" },
      { event: "Żaneta" },
    ]);
  });

  it.each(["new", "cleared"])(
    "checks child rows after the parent table exists in a %s database",
    async (state) => {
      const { path, file } = fixture();
      const target = `${path}.new.db`;
      if (state === "cleared") {
        using db = new DatabaseSync(target);
        db.exec("CREATE TABLE old(id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE old; ANALYZE");
      }
      const tables = `
      PRAGMA foreign_keys=OFF;
      BEGIN;
      CREATE TABLE child(parent_id INTEGER REFERENCES parent(id));
      INSERT INTO child VALUES (7);
      CREATE TABLE parent(id INTEGER PRIMARY KEY);
    `;
      writeFileSync(file, `${tables}COMMIT;`);
      await expect(importDatabase(target, { file })).rejects.toThrow(/foreign key/iu);
      expect(
        readDirect(target, "SELECT name FROM sqlite_schema WHERE name IN ('parent', 'child')"),
      ).toEqual([]);

      writeFileSync(file, `${tables}INSERT INTO parent VALUES (7); COMMIT;`);
      await importDatabase(target, { file });
      expect(readDirect(target, "SELECT parent_id FROM child")).toEqual([{ parent_id: 7 }]);
      expect(readDirect(target, "PRAGMA foreign_key_check")).toEqual([]);
    },
  );

  it("defers foreign keys until the whole file has run", async () => {
    const { path, file } = fixture();
    writeFileSync(
      file,
      `
      INSERT INTO items(owner_id, label) VALUES (3, 'new');
      INSERT INTO owners VALUES (3, 'Bob');
    `,
    );
    await importDatabase(path, { file });
    expect(readDirect(path, "SELECT name FROM owned WHERE id = 4")).toEqual([{ name: "Bob" }]);
  });

  it.each([
    ["INSERT INTO owners VALUES (1, 'duplicate');", /unique/iu],
    ["INSERT INTO items(owner_id) VALUES (99);", /foreign key/iu],
    ["COMMIT; INSERT INTO missing VALUES (1);", /commit/iu],
    ["SAVEPOINT split;", /savepoint/iu],
    ["ATTACH ':memory:' AS other;", /attach/iu],
    ["\0INSERT INTO missing VALUES (1);", /nul/iu],
  ] as const)("rolls back changes when the dump ends with %s", async (tail, error) => {
    const { path, file } = fixture();
    writeFileSync(file, `CREATE TABLE added(x); UPDATE owners SET name = 'lost'; ${tail}`);
    await expect(importDatabase(path, { file })).rejects.toThrow(error);
    expect(readDirect(path, "SELECT name FROM owners WHERE id = 1")).toEqual([{ name: "Ada" }]);
    expect(readDirect(path, "SELECT name FROM sqlite_schema WHERE name = 'added'")).toEqual([]);
  });

  it.each([
    ["COMMIT; DELETE FROM owners;", /after COMMIT/iu],
    ["", /without a COMMIT/iu],
    ["ROLLBACK;", /BEGIN and COMMIT/iu],
  ] as const)("refuses a broken transaction wrapper ending in %s", async (tail, error) => {
    const { path, file } = fixture();
    writeFileSync(file, `BEGIN; DELETE FROM items; ${tail}`);
    await expect(importDatabase(path, { file })).rejects.toThrow(error);
    expect(readDirect(path, "SELECT count(*) AS n FROM items")).toEqual([{ n: 3 }]);
  });

  it("rolls back a running import when the caller aborts", async () => {
    const { path, file } = fixture();
    writeFileSync(
      file,
      `
      DELETE FROM items;
      WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 10000000)
      SELECT count(*) FROM c;
    `,
    );
    const controller = new AbortController();
    const pending = importDatabase(path, { file, signal: controller.signal });
    try {
      await vi.waitFor(() => expect(existsSync(`${path}-journal`)).toBe(true), { timeout: 5000 });
    } finally {
      controller.abort(new Error("stop"));
    }
    await expect(pending).rejects.toThrow("stop");
    expect(readDirect(path, "SELECT count(*) AS n FROM items")).toEqual([{ n: 3 }]);
  });
});
