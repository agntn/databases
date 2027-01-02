/// <reference types="node" />
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const dir = mkdtempSync("shop-");
const db = new DatabaseSync(join(dir, "shop.db"));
try {
  db.exec(`
    CREATE TABLE orders(id INTEGER PRIMARY KEY, status TEXT);
    INSERT INTO orders(status) VALUES ('open'), ('open'), ('open'), ('open');
    CREATE TABLE receipts(id INTEGER PRIMARY KEY, body BLOB NOT NULL);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 11)
    INSERT INTO receipts SELECT 9007199254740992 + i, zeroblob(2000) FROM n;
  `);
} finally {
  db.close();
}
mkdirSync(join(dir, "migrations"));
writeFileSync(join(dir, "migrations/0001_status.sql"), "CREATE INDEX ix ON orders(status);\n");
console.log(dir);
