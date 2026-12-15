import { readFileSync } from "node:fs";
import { constants, DatabaseSync } from "node:sqlite";
import { DatabasesError } from "../core/errors.ts";

const BLOCKED_PRAGMAS: Readonly<Record<string, true>> = {
  journal_mode: true,
  writable_schema: true,
};

/**
 * SQLite parses the dump's transaction commands but only the caller can commit.
 * @param db - Connection inside the import transaction.
 * @param sql - The whole dump, including any triggers.
 */
function runDump(db: DatabaseSync, sql: string): void {
  let started = false;
  let wrapped = false;
  let ended = false;
  let refusal: string | undefined;
  let encoding: string | undefined;
  const deny = (reason: string): number => {
    refusal = reason;
    return constants.SQLITE_DENY;
  };
  const transaction = (name: string | null): number => {
    if (name === "BEGIN" && !started && !wrapped) {
      wrapped = true;
      return constants.SQLITE_IGNORE;
    }
    if (name === "COMMIT" && wrapped) {
      ended = true;
      return constants.SQLITE_IGNORE;
    }
    return deny("The dump can wrap its SQL in one BEGIN and COMMIT pair");
  };
  const afterCommit = "The dump contains SQL after COMMIT";
  const pragma = (name: string, value: string | null): number => {
    if (name === "encoding" && value) {
      const requested = value.toLowerCase().replace("-", "");
      if (encoding && encoding !== requested) return deny("The dump changes its text encoding");
      encoding = requested;
    }
    if (name === "foreign_keys" || name === "defer_foreign_keys") return constants.SQLITE_IGNORE;
    if (Object.hasOwn(BLOCKED_PRAGMAS, name)) {
      return deny(`The import can't change PRAGMA ${name}`);
    }
    return ended ? deny(afterCommit) : constants.SQLITE_OK;
  };
  db.setAuthorizer((action, name, value) => {
    if (action === constants.SQLITE_PRAGMA) return pragma(name?.toLowerCase() ?? "", value);
    if (ended) return deny(afterCommit);
    if (action === constants.SQLITE_TRANSACTION) return transaction(name);
    if (action === constants.SQLITE_ATTACH || action === constants.SQLITE_DETACH) {
      return deny("The import can't attach or detach another database");
    }
    if (action === constants.SQLITE_SAVEPOINT)
      return deny("The import can't run savepoint commands");
    started = true;
    return constants.SQLITE_OK;
  });
  try {
    db.exec(sql);
    if (wrapped && !ended) {
      throw new DatabasesError("The dump has a BEGIN without a COMMIT", { code: "refused" });
    }
  } catch (error) {
    if (refusal) {
      throw new DatabasesError(refusal, {
        code: "refused",
        engineCode: "SQLITE_AUTH",
        cause: error,
      });
    }
    throw error;
  } finally {
    db.setAuthorizer(null);
  }
  if (encoding) checkEncoding(db, encoding);
}

function checkEncoding(db: DatabaseSync, encoding: string): void {
  const actual = String(db.prepare("PRAGMA encoding").get()?.encoding)
    .toLowerCase()
    .replace("-", "");
  if (actual !== encoding && !(encoding === "utf16" && actual.startsWith("utf16"))) {
    throw new DatabasesError("The dump and the SQLite database use different text encodings", {
      code: "refused",
    });
  }
}

/**
 * A fresh dump can insert rows before the referenced table even exists.
 * @param path - Destination database, created if missing.
 * @param file - Descriptor for the inspected SQL dump.
 */
export function importSqlite(path: string, file: number): void {
  const sql = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  if (sql.includes("\0")) {
    throw new DatabasesError("The SQL dump contains a NUL byte", { code: "query" });
  }
  using db = new DatabaseSync(path, { timeout: 5000, enableForeignKeyConstraints: true });
  db.enableDefensive(true);
  const empty = !db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1",
    )
    .get();
  if (empty) db.exec("PRAGMA foreign_keys=OFF");
  db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON");
  runDump(db, sql);
  if (empty) {
    const check = db.prepare("PRAGMA foreign_key_check");
    check.setReadBigInts(true);
    if (check.get()) {
      throw new DatabasesError("The dump leaves a broken foreign key", { code: "query" });
    }
  }
  db.exec("COMMIT");
}
