import { isUtf8 } from "node:buffer";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { DatabasesError } from "../core/errors.ts";
import { quoteIdentifier } from "../core/provider.ts";

interface Table {
  readonly name: string;
  readonly withoutRowid: boolean;
  readonly utf8: boolean;
}

function writableColumns(db: DatabaseSync, table: Table): string[] {
  const name = quoteIdentifier(table.name);
  const columns = db.prepare(`PRAGMA main.table_xinfo(${name})`).all();
  const names = columns
    .filter((column) => column.hidden === 0)
    .map((column) => String(column.name));
  if (table.withoutRowid) return names;

  /** A separate primary key index rules out a rowid alias. */
  const hasKey = columns.some((column) => column.pk === 1);
  if (
    hasKey &&
    !db
      .prepare(`PRAGMA main.index_list(${name})`)
      .all()
      .some((index) => index.origin === "pk")
  ) {
    return names;
  }
  const alias = ["rowid", "_rowid_", "oid"].find(
    (key) => !columns.some((column) => String(column.name).toLowerCase() === key),
  );
  if (alias) names.unshift(alias);
  return names;
}

/**
 * SQLite's quote() cuts text at the first NUL.
 * @param column - Quoted column name.
 * @returns {string} SQL for an uncut value.
 */
function projection(column: string): string {
  return `CASE typeof(${column}) WHEN 'text' THEN CAST(${column} AS BLOB) WHEN 'real' THEN ${column} ELSE quote(${column}) END`;
}

/**
 * Older SQLite parsers can round decimal literals one bit off.
 * @param value - A SQLite REAL.
 * @returns {string} An exact integer scaled by powers of two.
 */
function realLiteral(value: number): string {
  if (!Number.isFinite(value)) return value < 0 ? "-1e999" : "1e999";
  if (Object.is(value, -0)) return "-0.0";
  if (Number.isSafeInteger(value)) return `${value}.0`;

  let exponent = Math.max(-1074, Math.floor(Math.log2(Math.abs(value))) - 52);
  let significand = value / 2 ** exponent;
  /** log2 can round up just below a power of two. */
  if (!Number.isInteger(significand)) {
    significand *= 2;
    exponent -= 1;
  }
  let sql = `${significand}*1.0`;
  const operator = exponent < 0 ? "/" : "*";
  for (let bits = Math.abs(exponent); bits > 0; bits -= 52) {
    sql += `${operator}${2 ** Math.min(bits, 52)}`;
  }
  return sql;
}

function literal(value: string | number | Uint8Array, utf8: boolean): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return realLiteral(value);
  const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (utf8 && !bytes.includes(0) && isUtf8(bytes)) {
    return `'${bytes.toString().replaceAll("'", "''")}'`;
  }
  return `CAST(X'${bytes.toString("hex")}' AS TEXT)`;
}

function* inserts(db: DatabaseSync, table: Table): Generator<string> {
  const name = quoteIdentifier(table.name);
  const columns = writableColumns(db, table).map(quoteIdentifier);
  const prefix = `INSERT INTO ${name} (${columns.join(", ")}) VALUES (`;
  const statement = db.prepare(`SELECT ${columns.map(projection).join(", ")} FROM main.${name}`);
  statement.setReturnArrays(true);
  for (const row of statement.iterate() as Iterable<(string | number | Uint8Array)[]>) {
    yield `${prefix}${row.map((value) => literal(value, table.utf8)).join(", ")});\n`;
  }
}

function listTables(db: DatabaseSync, utf8: boolean): { tables: Table[]; sequence: boolean } {
  const tables: Table[] = [];
  let sequence = false;
  for (const row of db.prepare("PRAGMA main.table_list").iterate()) {
    const name = String(row.name);
    if (row.type === "virtual") {
      throw new DatabasesError(`Cannot export SQLite virtual table ${quoteIdentifier(name)}`, {
        code: "unsupported",
        provider: "sqlite",
      });
    }
    if (name === "sqlite_sequence") sequence = true;
    if (row.type === "table" && !name.startsWith("sqlite_")) {
      tables.push({ name, withoutRowid: row.wr === 1, utf8 });
    }
  }

  return { tables, sequence };
}

function* dump(db: DatabaseSync): Generator<string> {
  db.exec("BEGIN");
  const encoding = String(db.prepare("PRAGMA encoding").get()?.encoding);
  const utf8 = encoding === "UTF-8";
  const { tables, sequence } = listTables(db, utf8);
  yield `PRAGMA foreign_keys=OFF;\nPRAGMA encoding='${encoding}';\nBEGIN TRANSACTION;\n`;
  const definitions = db.prepare(`SELECT sql FROM sqlite_schema
    WHERE type = ? AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY rowid`);
  /** sqlite_sequence can outlive the last AUTOINCREMENT table. */
  const seedSequence =
    "CREATE TABLE dump_seq(id INTEGER PRIMARY KEY AUTOINCREMENT);\nDROP TABLE dump_seq;\n";
  if (sequence) yield seedSequence;
  for (const row of definitions.iterate("table")) yield `${String(row.sql)};\n`;
  for (const table of tables) yield* inserts(db, table);
  if (sequence) {
    yield "DELETE FROM sqlite_sequence;\n";
    yield* inserts(db, { name: "sqlite_sequence", withoutRowid: false, utf8 });
  }
  for (const type of ["index", "view", "trigger"]) {
    for (const row of definitions.iterate(type)) yield `${String(row.sql)}\n;\n`;
  }
  yield "COMMIT;\nPRAGMA foreign_keys=ON;\n";
}

/**
 * Read one snapshot in the SQLite child.
 * @param path - Source file.
 * @yields {string} SQL for an empty database.
 * @throws {DatabasesError} If SQLite can't export the file.
 */
export function* exportSqlite(path: string): Generator<string> {
  if (!existsSync(path)) {
    throw new DatabasesError(`No SQLite file at ${path}`, { code: "config", provider: "sqlite" });
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    db.enableDefensive(true);
    yield* dump(db);
  } catch (error) {
    if (!(error instanceof Error) || !("errstr" in error)) throw error;
    throw new DatabasesError(error.message, {
      code: "query",
      provider: "sqlite",
      engineCode: String(error.errstr),
      cause: error,
    });
  } finally {
    db?.close();
  }
}
