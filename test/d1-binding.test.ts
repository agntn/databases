import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createD1 } from "../src/d1.ts";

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

it("rejects both reads when preparing the statement fails", async () => {
  using db = new DatabaseSync(":memory:");
  const d1 = client(db);
  const sql = "SELECT * FROM missing";
  await expect(d1.first(sql)).rejects.toThrow("no such table");
  await expect(d1.all(sql)).rejects.toThrow("no such table");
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
