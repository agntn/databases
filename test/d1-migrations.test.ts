import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { expect, it, onTestFinished } from "vite-plus/test";
import { readMigrations } from "../src/migrations.ts";
import { applyMigrations, createD1, D1Costs } from "../src/providers/d1/binding.ts";
import { localD1 } from "./local-d1.ts";

const table = "reviews_history";

async function database() {
  const dir = mkdtempDisposableSync(join(tmpdir(), "d1-migrations-"));
  onTestFinished(() => dir.remove());
  const proxy = await localD1(dir.path);
  onTestFinished(() => proxy.dispose());
  return proxy.env.DB;
}

async function migration(sql: string, name = "0001_reviews.sql") {
  using dir = mkdtempDisposableSync(join(tmpdir(), "reviews-"));
  writeFileSync(join(dir.path, name), sql);
  const [file] = await readMigrations({ directory: dir.path });
  if (!file) throw new Error(`Missing ${name}`);
  return file;
}

/* Neither Worker may write until both have checked the same history. */
function workers(binding: D1Database) {
  const ready = Promise.withResolvers<void>();
  let waiting = 0;
  function worker() {
    return createD1({
      prepare: (sql) => binding.prepare(sql),
      async batch(statements: readonly D1PreparedStatement[]) {
        if (++waiting === 2) ready.resolve();
        await ready.promise;
        return binding.batch([...statements]);
      },
    });
  }
  return [worker(), worker()] as const;
}

it("gives two Workers one new column and one record", async () => {
  const binding = await database();
  const db = createD1(binding);
  await db.run("CREATE TABLE tracks (id INTEGER)");
  await db.run("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT)");
  await db.run("INSERT INTO d1_migrations (name) VALUES ('0001_reviews.sql')");
  const file = await migration("ALTER TABLE tracks ADD COLUMN stars INTEGER;");
  const files = [file];
  const results = await Promise.all(
    workers(binding).map((worker) => applyMigrations(worker, { files, table })),
  );
  const applied = results.flatMap((result) => result.applied);
  expect(applied).toMatchObject([{ name: "0001_reviews.sql", checksum: file.checksum }]);
  expect(applied[0]?.appliedAt).toMatch(/Z$/);
  await db.run("INSERT INTO tracks VALUES (1, 5)");
  expect(await db.all("SELECT * FROM tracks")).toEqual([{ id: 1, stars: 5 }]);
  expect(
    await db.all("SELECT name, checksum, applied_at AS appliedAt FROM reviews_history"),
  ).toEqual(applied);
  expect(await db.all("SELECT * FROM d1_migrations")).toEqual([
    { id: 1, name: "0001_reviews.sql" },
  ]);
  expect(await applyMigrations(db, { files, table: "Reviews_History" })).toEqual({ applied: [] });
});

it("refuses the losing Worker if the same name meant different SQL", async () => {
  const [left, right] = workers(await database());
  const a = await migration("CREATE TABLE tracks (id INTEGER)");
  const b = await migration("CREATE TABLE albums (id INTEGER)");
  const results = await Promise.allSettled([
    applyMigrations(left, { files: [a], table }),
    applyMigrations(right, { files: [b], table }),
  ]);
  expect(results.filter((r) => r.status === "rejected")).toMatchObject([
    { reason: { code: "refused" } },
  ]);
  expect(
    await left.all("SELECT name FROM sqlite_schema WHERE name IN ('tracks', 'albums')"),
  ).toEqual([{ name: results[0].status === "fulfilled" ? "tracks" : "albums" }]);
});

it("rolls back the failing file and retries it without replaying earlier files", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "d1-migrations-"));
  const costs = new D1Costs();
  const db = createD1(await database(), costs);
  writeFileSync(
    join(dir.path, "0001_reviews.sql"),
    "CREATE TABLE reviews (stars INTEGER CHECK (stars <= 5))",
  );
  const seed = join(dir.path, "0002_seed.sql");
  writeFileSync(seed, "INSERT INTO reviews VALUES (5); INSERT INTO reviews VALUES (11);");
  const files = await readMigrations({ directory: dir.path });
  await expect(applyMigrations(db, { table, files })).rejects.toThrow(/CHECK constraint/);
  expect(costs.snapshot().rows_written).toBeGreaterThan(0);
  expect(await db.all("SELECT * FROM reviews")).toEqual([]);
  expect(await db.all("SELECT name FROM reviews_history")).toEqual([{ name: "0001_reviews.sql" }]);
  writeFileSync(seed, "INSERT INTO reviews VALUES (5);");
  const fixed = await readMigrations({ directory: dir.path });
  const result = await applyMigrations(db, { table, files: fixed });
  expect(result.applied.map((row) => row.name)).toEqual(["0002_seed.sql"]);
  expect(await db.all("SELECT * FROM reviews")).toEqual([{ stars: 5 }]);
});

it("checks the whole bundle before writing a pending file", async () => {
  const db = createD1(await database());
  const original = await migration("CREATE TABLE tracks (id INTEGER)");
  await applyMigrations(db, { table, files: [original] });
  const edited = await migration("CREATE TABLE albums (id INTEGER)");
  const first = await migration("INSERT INTO tracks VALUES (1)", "0000_first.sql");
  await expect(applyMigrations(db, { table, files: [first, edited] })).rejects.toMatchObject({
    code: "refused",
  });
  await expect(
    applyMigrations(db, { table, files: [{ ...first, sql: "DROP TABLE tracks" }] }),
  ).rejects.toThrow(/checksum/);
  await expect(applyMigrations(db, { table, files: [first, first] })).rejects.toThrow(/Duplicate/);
  for (const reserved of [
    "D1_migrations",
    "databases_migrations",
    "main.other",
    "a; DROP TABLE tracks",
  ]) {
    for (const files of [[], [edited]]) {
      await expect(applyMigrations(db, { table: reserved, files })).rejects.toMatchObject({
        code: "config",
      });
    }
  }
  expect(await db.all("SELECT name FROM reviews_history")).toEqual([{ name: "0001_reviews.sql" }]);
  expect(await db.all("SELECT * FROM tracks")).toEqual([]);
});
