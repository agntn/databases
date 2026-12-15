import { readFileSync } from "node:fs";
import { constants, DatabaseSync } from "node:sqlite";
import { DatabasesError } from "../core/errors.ts";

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
  const pragma = (name: string | undefined): number => {
    if (name === "foreign_keys" || name === "defer_foreign_keys") return constants.SQLITE_IGNORE;
    if (name === "journal_mode" || name === "writable_schema") {
      return deny(`The import can't change PRAGMA ${name}`);
    }
    return ended ? deny(afterCommit) : constants.SQLITE_OK;
  };
  db.setAuthorizer((action, name) => {
    if (action === constants.SQLITE_PRAGMA) return pragma(name?.toLowerCase());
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
}

/**
 * Tables in a dump can precede the rows they reference. Check those keys at commit.
 * @param path - Destination database, created if missing.
 * @param file - UTF-8 SQL dump.
 */
export function importSqlite(path: string, file: string): void {
  const sql = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  if (sql.includes("\0")) {
    throw new DatabasesError("The SQL dump contains a NUL byte", { code: "query" });
  }
  using db = new DatabaseSync(path, { timeout: 5000, enableForeignKeyConstraints: true });
  db.enableDefensive(true);
  db.exec("BEGIN IMMEDIATE; PRAGMA defer_foreign_keys=ON");
  runDump(db, sql);
  db.exec("COMMIT");
}
