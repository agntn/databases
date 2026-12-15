import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createD1 } from "@agntn/databases/d1/binding";
import { expect, it } from "vite-plus/test";
import { compareD1Schema } from "../src/index.ts";
import { localD1 } from "./local-d1.ts";

it("reports changes from the SQLite reference even after Wrangler recorded the migration", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "schema-"));
  const file = join(directory.path, "expected.db");
  using db = new DatabaseSync(file);
  const proxy = await localD1(directory.path);
  try {
    const client = createD1(proxy.env.DB);
    db.exec("CREATE TABLE _cf_KV (key TEXT)");
    await client.run("CREATE TABLE d1_migrations (name TEXT)");
    await client.run("INSERT INTO d1_migrations VALUES ('001.sql')");
    expect(await compareD1Schema(file, client)).toEqual([]);
    const schema = [
      "CREATE TABLE albums (artist TEXT, title TEXT, UNIQUE(artist, title))",
      `CREATE TABLE tracks (artist TEXT, title TEXT NOT NULL, old TEXT, FOREIGN KEY(artist, title) REFERENCES albums(artist, title))`,
      `CREATE INDEX "by title" ON tracks(title)`,
      "CREATE INDEX lookup ON tracks(lower(title)) WHERE artist IS NOT NULL",
    ];
    for (const sql of schema) {
      db.exec(sql);
      await client.run(sql);
    }
    expect(await compareD1Schema(file, client)).toEqual([]);
    await client.run(`DROP INDEX "by title"`);
    expect(await compareD1Schema(file, client)).toEqual([
      {
        kind: "index",
        table: "tracks",
        name: "by title",
        status: "missing",
        reference: schema[2],
        live: null,
      },
    ]);
    await client.run("DROP TABLE tracks");
    await client.run(
      "CREATE TABLE tracks (artist TEXT, title TEXT, added TEXT, FOREIGN KEY(artist, title) REFERENCES albums(artist, title) ON DELETE CASCADE)",
    );
    await client.run("CREATE INDEX lookup ON tracks(upper(title)) WHERE artist IS NOT NULL");
    await client.run("CREATE TABLE d1_migrations_legacy (id INTEGER)");
    db.exec("CREATE TABLE sqlitex_history (id INTEGER)");
    db.exec("CREATE TABLE _cfx_history (id INTEGER)");
    const diff = await compareD1Schema(file, client);
    expect(diff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "index", name: "by title", status: "missing", live: null }),
        expect.objectContaining({ kind: "index", name: "lookup", status: "changed" }),
        expect.objectContaining({ kind: "table", name: "tracks", status: "changed" }),
        expect.objectContaining({
          kind: "table",
          name: "d1_migrations_legacy",
          status: "unexpected",
          reference: null,
        }),
        expect.objectContaining({ kind: "table", name: "sqlitex_history", status: "missing" }),
        expect.objectContaining({ kind: "table", name: "_cfx_history", status: "missing" }),
        expect.objectContaining({ kind: "column", name: "old", status: "missing" }),
        expect.objectContaining({ kind: "column", name: "added", status: "unexpected" }),
        expect.objectContaining({
          kind: "column",
          table: "tracks",
          name: "title",
          status: "changed",
        }),
        expect.objectContaining({
          kind: "foreign key",
          name: '["artist","title"]',
          status: "changed",
        }),
      ]),
    );
    const title = diff.find((item) => item.table === "tracks" && item.name === "title");
    expect(title?.reference).toContain('"notNull":1');
    expect(title?.live).toContain('"notNull":0');
    expect(diff.find((item) => item.kind === "foreign key")?.live).toContain("CASCADE");
    await expect(compareD1Schema(join(directory.path, "missing.db"), client)).rejects.toThrow();
  } finally {
    await proxy.dispose();
  }
});

it("doesn't mistake a missing D1 result for an empty database", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "empty-"));
  const file = join(directory.path, "expected.db");
  new DatabaseSync(file).close();
  await expect(compareD1Schema(file, { all: async () => [] })).rejects.toThrow(
    "Incomplete live schema",
  );
});
