import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { expect, expectTypeOf, it } from "vite-plus/test";
import { getPlatformProxy } from "wrangler";
import { createD1, D1Costs } from "../src/d1-binding.ts";
import type { D1Client, D1Meta } from "../src/d1.ts";

class Statement {
  readonly query: StatementSync;
  readonly values: readonly SQLInputValue[];

  constructor(query: StatementSync, values: readonly SQLInputValue[] = []) {
    this.query = query;
    this.values = values;
  }

  bind(...values: SQLInputValue[]): Statement {
    return new Statement(this.query, values);
  }

  run() {
    const { changes } = this.query.run(...this.values);
    return Promise.resolve({ meta: { changes: Number(changes) } });
  }

  all<T>() {
    return Promise.resolve({ results: this.query.all(...this.values) as T[] });
  }

  first<T>() {
    return Promise.resolve((this.query.get(...this.values) as T | undefined) ?? null);
  }
}

function client(db: DatabaseSync) {
  return createD1({ prepare: (sql) => new Statement(db.prepare(sql)) });
}

it("binds values in order without putting them in the SQL", async () => {
  using db = new DatabaseSync(":memory:");
  const statement = client(db).prepare("SELECT ? AS name, ? AS id", ["O'Neil", 0]);
  expect(await statement.first()).toEqual({ name: "O'Neil", id: 0 });
});

interface LocalStatement {
  bind(...values: unknown[]): LocalStatement;
  all<T>(): Promise<{ results: T[]; meta: D1Meta }>;
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta: { changes: number } }>;
}

interface LocalDatabase {
  prepare(sql: string): LocalStatement;
  batch(statements: LocalStatement[]): Promise<{ results: unknown[]; meta: D1Meta }[]>;
}

function localD1(directory: string) {
  const configPath = join(directory, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "batch-test",
      compatibility_date: "2026-01-01",
      d1_databases: [{ binding: "DB", database_name: "tracks", database_id: "local" }],
    }),
  );
  return getPlatformProxy<{ DB: LocalDatabase }>({ configPath, persist: false });
}

it("rolls back a failed D1 batch and keeps successful results in order", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "d1-batch-"));
  const proxy = await localD1(dir.path);
  try {
    const db = createD1(proxy.env.DB);
    await db.all("CREATE TABLE tracks (id INTEGER PRIMARY KEY, title TEXT UNIQUE)");
    const sql = "INSERT INTO tracks (title) VALUES (?)";
    await expect(db.batch([db.prepare(sql, ["Demo"]), db.prepare(sql, ["Demo"])])).rejects.toThrow(
      /UNIQUE/,
    );
    expect(await db.all("SELECT * FROM tracks")).toEqual([]);
    expect(await db.batch([])).toEqual([]);
    const [insert, update, lookup] = await db.batch([
      db.prepare(sql, ["Demo"]),
      db
        .prepare<{ title: string }>("UPDATE tracks SET title = ? WHERE id = ? RETURNING title")
        .bind("Live", 1),
      db.prepare<{ id: number }>("SELECT id FROM tracks WHERE title = ?", ["Live"]),
    ]);
    expectTypeOf(update.results).toEqualTypeOf<{ title: string }[]>();
    expectTypeOf(lookup.results).toEqualTypeOf<{ id: number }[]>();
    expect(insert.results).toEqual([]);
    expect(insert.meta.changes).toBe(1);
    expect(update.results).toEqual([{ title: "Live" }]);
    expect(lookup.results).toEqual([{ id: 1 }]);
    const app: D1Client = db;
    const write = await app.query<{ id: number }>(`${sql} RETURNING id`, ["Encore"]);
    expect(write.results).toEqual([{ id: 2 }]);
    expect(write.meta).toMatchObject({ changes: 1, last_row_id: 2 });
    expect(write.meta.rows_written).toBe(insert.meta.rows_written);
    const read = await app.query("SELECT id FROM tracks WHERE title = ?", ["Live"]);
    expect(read.results).toEqual(lookup.results);
    expect(read.meta.rows_read).toBe(lookup.meta.rows_read);
    expect(read.meta.rows_written).toBe(0);
    expect(read.meta.duration).toEqual(expect.any(Number));
    expect((await app.run("UPDATE tracks SET title = ? WHERE id = 2", ["Remix"])).changes).toBe(1);
    expect(await app.first(`${sql} RETURNING id`, ["Finale"])).toEqual({ id: 3 });
    expect(await app.all("UPDATE tracks SET title = ? WHERE id = 0 RETURNING id", ["X"])).toEqual(
      [],
    );
    const writes = new D1Costs();
    const reads = new D1Costs();
    const left = createD1(proxy.env.DB, writes);
    const right = createD1(proxy.env.DB, reads);
    await left.batch([]);
    const [batch, row, rows] = await Promise.all([
      left.batch(
        [1, 2, 3].map((id) => left.prepare("UPDATE tracks SET id = id WHERE id = ?", [id])),
      ),
      right.query("SELECT count(*) AS n FROM tracks"),
      right.query("SELECT id FROM tracks WHERE id = 0"),
    ]);
    expect(row.results).toEqual([{ n: 3 }]);
    expect(rows.results).toEqual([]);
    expect(writes.snapshot()).toEqual({
      calls: 1,
      statements: 3,
      rows_read: batch.reduce((sum, item) => sum + Number(item.meta.rows_read), 0),
      rows_written: batch.reduce((sum, item) => sum + Number(item.meta.rows_written), 0),
      duration: batch.reduce((sum, item) => sum + Number(item.meta.duration), 0),
      incomplete: [],
    });
    expect(writes.snapshot().rows_written).toBeGreaterThan(0);
    expect(reads.snapshot()).toEqual({
      calls: 2,
      statements: 2,
      rows_read: Number(row.meta.rows_read) + Number(rows.meta.rows_read),
      rows_written: 0,
      duration: Number(row.meta.duration) + Number(rows.meta.duration),
      incomplete: [],
    });
    expect(reads.snapshot().rows_read).toBeGreaterThan(0);
    expect(await right.first("SELECT count(*) AS n FROM tracks")).toEqual({ n: 3 });
    expect(await right.all("SELECT id FROM tracks WHERE id = 0")).toEqual([]);
    expect(reads.snapshot()).toMatchObject({ calls: 4, statements: 4, incomplete: [] });
    const deleted = await app.all<{ id: number }>("DELETE FROM tracks RETURNING id");
    expect(deleted.map(({ id }) => id).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  } finally {
    await proxy.dispose();
  }
});

it("distinguishes 20 author calls from one IN or one D1 batch", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "d1-repeats-"));
  const proxy = await localD1(dir.path);
  try {
    const separate = new D1Costs({ repeats: true });
    const combined = new D1Costs({ repeats: true });
    const batched = new D1Costs({ repeats: true });
    const db = createD1(proxy.env.DB, separate);
    const batch = createD1(proxy.env.DB, batched);
    const setup = createD1(proxy.env.DB);
    await setup.run("CREATE TABLE authors AS SELECT value AS id FROM json_each(?)", [
      JSON.stringify(Array.from({ length: 20 }, (_, i) => i + 1)),
    ]);
    const ids = await db.all<{ id: number }>("SELECT id FROM authors");
    const sql = "SELECT id, 'private' AS note FROM authors WHERE id = ?";
    for (const { id } of ids) await db.first(sql, [id]);
    const values = ids.map(({ id }) => id);
    const lookup = `SELECT id FROM authors WHERE id IN (${values.map(() => "?").join(",")})`;
    expect(await createD1(proxy.env.DB, combined).all(lookup, values)).toHaveLength(20);
    await batch.batch(values.map((id) => batch.prepare(sql, [id])));
    expect(separate.snapshot()).toMatchObject({ calls: 21, statements: 21 });
    expect(separate.snapshot().repeats).toEqual({
      groups: [{ firstCall: 2, calls: 20 }],
      skipped: 0,
    });
    expect(combined.snapshot()).toMatchObject({ calls: 1, statements: 1, repeats: { groups: [] } });
    expect(batched.snapshot()).toMatchObject({ calls: 1, statements: 20, repeats: { groups: [] } });
  } finally {
    await proxy.dispose();
  }
});

it("counts each SQL once per successful D1 call across batches and direct lookups", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "d1-repeats-"));
  const proxy = await localD1(dir.path);
  try {
    const costs = new D1Costs({ repeats: true });
    const db = createD1(proxy.env.DB, costs);
    const sql = "SELECT ? AS id";
    const lookup = db.prepare<{ id: number }>(sql);
    await expect(db.batch([lookup.bind(0), db.prepare("SELECT * FROM missing")])).rejects.toThrow();
    await db.batch([]);
    const other = db.prepare("SELECT 42");
    const rows = await db.batch([lookup.bind(1), other, db.prepare(sql, [2])]);
    expect(rows[0].results).toEqual([{ id: 1 }]);
    expect(rows[2].results).toEqual([{ id: 2 }]);
    expect(costs.snapshot().repeats).toEqual({ groups: [], skipped: 0 });
    await db.batch([lookup.bind(3), other]);
    await db.batch([db.prepare(sql, [4])]);
    await db.first(sql, [5]);
    expect(costs.snapshot()).toMatchObject({ calls: 4, statements: 7 });
    expect(costs.snapshot().repeats).toEqual({
      groups: [
        { firstCall: 1, calls: 4 },
        { firstCall: 1, calls: 2 },
      ],
      skipped: 0,
    });
  } finally {
    await proxy.dispose();
  }
});

it("keeps counting known SQL after the limit without changing earlier snapshots", async () => {
  using db = new DatabaseSync(":memory:");
  const costs = new D1Costs({ repeats: true });
  const tracked = createD1({ prepare: (sql) => new Statement(db.prepare(sql)) }, costs);
  const sql = "SELECT ? AS name";
  await tracked.query(sql, ["Ada"]);
  await tracked.run(sql, ["Grace"]);
  await expect(tracked.run("INSERT INTO missing DEFAULT VALUES")).rejects.toThrow("no such table");
  const before = costs.snapshot();
  for (let i = 0; i < 64; i++) await tracked.all(`SELECT ${i}`);
  await tracked.all(`SELECT 1 /*${"x".repeat(4096)}*/`);
  await tracked.all(sql, ["Linus"]);
  expect(before.repeats).toEqual({ groups: [{ firstCall: 1, calls: 2 }], skipped: 0 });
  expect(costs.snapshot().repeats).toEqual({ groups: [{ firstCall: 1, calls: 3 }], skipped: 2 });
});

it("counts successful query and run calls even without metadata", async () => {
  using db = new DatabaseSync(":memory:");
  const costs = new D1Costs();
  const tracked = createD1({ prepare: (sql) => new Statement(db.prepare(sql)) }, costs);
  await tracked.run("CREATE TABLE plays (id INTEGER PRIMARY KEY)");
  await tracked.query("INSERT INTO plays DEFAULT VALUES RETURNING id");
  await expect(tracked.run("INSERT INTO missing DEFAULT VALUES")).rejects.toThrow("no such table");
  expect(db.prepare("SELECT count(*) AS n FROM plays").get()).toEqual({ n: 1 });
  expect(costs.snapshot()).toMatchObject({
    calls: 2,
    statements: 2,
    incomplete: ["rows_read", "rows_written", "duration"],
  });
});

it("keeps reported subtotals when one statement omits a counter", () => {
  const costs = new D1Costs();
  costs.record({ meta: { rows_read: 4, rows_written: 0, duration: 1.5 } });
  const first = costs.snapshot();
  costs.record([
    { meta: { rows_written: 1, duration: 2 } },
    { meta: { rows_read: 0, duration: 0 } },
  ]);
  expect(costs.snapshot()).toEqual({
    calls: 2,
    statements: 3,
    rows_read: 4,
    rows_written: 1,
    duration: 3.5,
    incomplete: ["rows_read", "rows_written"],
  });
  expect(first.incomplete).toEqual([]);
  expect(first.duration).toBe(1.5);
});

it("keeps each client on its own database", async () => {
  using a = new DatabaseSync(":memory:");
  using b = new DatabaseSync(":memory:");
  a.exec("CREATE TABLE items AS SELECT 1 AS id");
  b.exec("CREATE TABLE items AS SELECT 2 AS id");
  const left = client(a);
  const right = client(b);
  expect(await left.prepare("SELECT id FROM items").first()).toEqual({ id: 1 });
  expect(await right.prepare("SELECT id FROM items", []).first()).toEqual({ id: 2 });
});

it("rejects reads when preparing the statement fails", async () => {
  using db = new DatabaseSync(":memory:");
  const d1 = client(db);
  const sql = "SELECT * FROM missing";
  await expect(d1.first(sql)).rejects.toThrow("no such table");
  await expect(d1.all(sql)).rejects.toThrow("no such table");
  await expect(d1.query(sql)).rejects.toThrow("no such table");
});

it("returns whole documents past the last preview row", async () => {
  using db = new DatabaseSync(":memory:");
  const d1 = client(db);
  const document = JSON.stringify({ text: "Łódź".repeat(300) });
  const rows = await d1.all<{ id: number; doc: string }>(
    `WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM ids WHERE n < 1001)
     SELECT n AS id, ? AS doc FROM ids ORDER BY n`,
    [document],
  );
  expect(rows).toHaveLength(1001);
  expect(rows[1000]?.id).toBe(1001);
  expect(rows[1000]?.doc).toBe(document);
  expect(await d1.first("SELECT 1 WHERE 0")).toBeNull();
  expect(await d1.query("SELECT 1 WHERE 0")).toEqual({ results: [], meta: {} });
});

it("binds just the bytes in a view and keeps empty blobs distinct from NULL", async () => {
  using db = new DatabaseSync(":memory:");
  const bytes = Uint8Array.of(99, 0, 42, 0, 88);
  const d1 = client(db);
  const params = [new DataView(bytes.buffer, 1, 3), new Uint8Array(), null];
  const sql = "SELECT hex(?) AS data, typeof(?) AS empty, typeof(?) AS missing";
  expect(d1.prepare(sql, params).values[0]).toEqual(Uint8Array.of(0, 42, 0));
  const row = await d1.first<{ data: string; empty: string; missing: string }>(sql, params);
  expect(row).toEqual({ data: "002A00", empty: "blob", missing: "null" });
});
