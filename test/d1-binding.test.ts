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

  first() {
    return this.query.get(...this.values);
  }
}

function client(db: DatabaseSync) {
  return createD1({ prepare: (sql) => new Statement(db.prepare(sql)) });
}

it("binds values in order without putting them in the SQL", () => {
  using db = new DatabaseSync(":memory:");
  const statement = client(db).prepare("SELECT ? AS name, ? AS id", ["O'Neil", 0]);
  expect(statement.first()).toEqual({ name: "O'Neil", id: 0 });
});

it("keeps each client on its own database", () => {
  using a = new DatabaseSync(":memory:");
  using b = new DatabaseSync(":memory:");
  a.exec("CREATE TABLE items AS SELECT 1 AS id");
  b.exec("CREATE TABLE items AS SELECT 2 AS id");
  const left = client(a);
  const right = client(b);
  expect(left.prepare("SELECT id FROM items").first()).toEqual({ id: 1 });
  expect(right.prepare("SELECT id FROM items", []).first()).toEqual({ id: 2 });
});
