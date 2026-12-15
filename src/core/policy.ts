/**
 * The read-only policy for SQLite and D1, enforced by SQLite's own compiler.
 *
 * SQLite checks most actions as it prepares a statement. Some, like the pragma behind
 * `pragma_optimize`, wait until the first step. D1 gets no such step here: we only prepare
 * the statement against an empty copy of the remote schema before sending it.
 */

import { constants, type DatabaseSync, type StatementSync } from "node:sqlite";
import { DatabasesError } from "./errors.ts";

/** Pragmas that only read; a value after `=` or in parentheses is an argument, not a setting. */
const READ_PRAGMAS = new Set([
  "collation_list",
  "compile_options",
  "database_list",
  "foreign_key_check",
  "foreign_key_list",
  "function_list",
  "index_info",
  "index_list",
  "index_xinfo",
  "integrity_check",
  "module_list",
  "pragma_list",
  "quick_check",
  "table_info",
  "table_list",
  "table_xinfo",
]);

/** Pragmas that set a value when given one, so they read only without it. */
const SETTING_PRAGMAS = new Set([
  "analysis_limit",
  "application_id",
  "auto_vacuum",
  "automatic_index",
  "busy_timeout",
  "cache_size",
  "cache_spill",
  "cell_size_check",
  "checkpoint_fullfsync",
  "count_changes",
  "data_version",
  "default_cache_size",
  "defer_foreign_keys",
  "empty_result_callbacks",
  "encoding",
  "foreign_keys",
  "freelist_count",
  "full_column_names",
  "fullfsync",
  "hard_heap_limit",
  "ignore_check_constraints",
  "journal_mode",
  "journal_size_limit",
  "legacy_alter_table",
  "locking_mode",
  "max_page_count",
  "mmap_size",
  "page_count",
  "page_size",
  "query_only",
  "read_uncommitted",
  "recursive_triggers",
  "reverse_unordered_selects",
  "schema_version",
  "secure_delete",
  "short_column_names",
  "soft_heap_limit",
  "synchronous",
  "temp_store",
  "temp_store_directory",
  "threads",
  "trusted_schema",
  "user_version",
  "wal_autocheckpoint",
  "writable_schema",
]);

/** Functions that reach outside the database. */
const DENIED_FUNCTIONS = new Set([
  "load_extension",
  "readfile",
  "writefile",
  "edit",
  "fts3_tokenizer",
]);

/**
 * Decides a pragma: one that only reads, or one that sets a value when given none.
 *
 * @param first - Pragma name.
 * @param second - Its argument or value, `null` without one.
 * @returns {number} `SQLITE_OK` or `SQLITE_DENY`.
 */
function decidePragma(first: string | null, second: string | null): number {
  const name = (first ?? "").toLowerCase();
  const reads = READ_PRAGMAS.has(name) || (SETTING_PRAGMAS.has(name) && second === null);
  return reads ? constants.SQLITE_OK : constants.SQLITE_DENY;
}

/**
 * Decides a function call: everything but the functions that reach outside the database.
 *
 * @param _first - Unused by SQLite for functions.
 * @param second - Function name.
 * @returns {number} `SQLITE_OK` or `SQLITE_DENY`.
 */
function decideFunction(_first: string | null, second: string | null): number {
  return DENIED_FUNCTIONS.has((second ?? "").toLowerCase())
    ? constants.SQLITE_DENY
    : constants.SQLITE_OK;
}

// Allows the action.
const allow = (): number => constants.SQLITE_OK;

/** The only actions a read may take; anything missing here is denied. */
const RULES = new Map<number, (first: string | null, second: string | null) => number>([
  [constants.SQLITE_SELECT, allow],
  [constants.SQLITE_READ, allow],
  [constants.SQLITE_RECURSIVE, allow],
  [constants.SQLITE_FUNCTION, decideFunction],
  [constants.SQLITE_PRAGMA, decidePragma],
]);

/**
 * The authorizer decision for one action of a statement being prepared.
 *
 * @param action - SQLite action code.
 * @param first - First argument: table, pragma or file name.
 * @param second - Second argument: column, pragma value or function name.
 * @returns {number} `SQLITE_OK` for a read, `SQLITE_DENY` for everything else.
 */
function decide(action: number, first: string | null, second: string | null): number {
  return RULES.get(action)?.(first, second) ?? constants.SQLITE_DENY;
}

/**
 * The table read is the last chance to stop `pragma_optimize` before the query leaves for D1.
 *
 * @param action - SQLite action code.
 * @param first - Table name for a read.
 * @param second - Column name for a read.
 * @returns {number} `SQLITE_DENY` for `pragma_optimize`, the usual read policy otherwise.
 */
function decideD1(action: number, first: string | null, second: string | null): number {
  if (action === constants.SQLITE_READ && first?.toLowerCase() === "pragma_optimize") {
    return constants.SQLITE_DENY;
  }
  return decide(action, first, second);
}

/**
 * Allows only reads on this connection.
 *
 * @param db - Connection to guard.
 * @param target - D1 stops at prepare. A real table or view takes precedence over the pragma.
 */
export function guardReads(db: DatabaseSync, target: "sqlite" | "d1" = "sqlite"): void {
  const blockOptimize =
    target === "d1" &&
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE name = 'pragma_optimize' COLLATE NOCASE AND type IN ('table', 'view')",
      )
      .get();
  db.setAuthorizer(blockOptimize ? decideD1 : decide);
}

/** What SQLite says when the authorizer denies an action. */
const DENIED = /not authorized|prohibited/iu;

/**
 * Prepares exactly one statement, refusing a second one after it.
 *
 * @param db - Connection, guarded by `guardReads` for a read.
 * @param sql - Statement text.
 * @param mode - `read` names a denied action as a write; `write` reports the engine's error.
 * @returns {StatementSync} The prepared statement.
 * @throws {DatabasesError} `refused` for a write in read mode or a second statement, `query` for blank SQL or SQL the engine rejects.
 */
export function prepareOne(db: DatabaseSync, sql: string, mode: "read" | "write"): StatementSync {
  /* Node 26.1 prepares blank SQL into an already finalized statement instead of throwing. */
  if (stripComments(sql).trim() === "") {
    throw new DatabasesError("No statement to run", { code: "query" });
  }
  /*
   * VACUUM asks the authorizer only when it runs, not when it is prepared, and a D1 statement is
   * only prepared here. VACUUM can only open a statement, so its first word decides.
   */
  if (mode === "read" && firstWord(sql) === "VACUUM") {
    throw new DatabasesError(
      "Refused: VACUUM rewrites the database file. Only reads run here; use execute for it",
      { code: "refused" },
    );
  }
  const statement = compile(db, sql, mode);
  assertSingle(statement, sql);
  return statement;
}

/**
 * Prepares the first statement of `sql`, naming an authorizer denial as a refused write.
 *
 * @param db - Connection.
 * @param sql - Statement text.
 * @param mode - Whether a denial means a write was refused.
 * @returns {StatementSync} The prepared statement.
 */
function compile(db: DatabaseSync, sql: string, mode: "read" | "write"): StatementSync {
  try {
    return db.prepare(sql);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (mode === "read" && DENIED.test(message)) {
      throw new DatabasesError(
        "Refused: the statement writes, changes a setting, attaches a file or calls a function outside the database. Only reads run here; use execute for a write",
        { code: "refused", engineCode: "SQLITE_AUTH", cause: error },
      );
    }
    throw new DatabasesError(message, { code: "query", cause: error });
  }
}

/**
 * Throws unless the prepared statement is all there is, comments and semicolons aside.
 *
 * @param statement - The first statement, as SQLite prepared it.
 * @param sql - The whole text.
 */
function assertSingle(statement: StatementSync, sql: string): void {
  const first = statement.sourceSQL;
  const rest = sql.startsWith(first) ? sql.slice(first.length) : "";
  if (stripComments(rest).trim() !== "") {
    throw new DatabasesError(
      "Refused: send one statement per call. Everything after the first `;` would have run too",
      { code: "refused" },
    );
  }
}

/**
 * The first keyword of a statement, past whitespace and comments.
 *
 * @param sql - Statement text.
 * @returns {string} The word in upper case, or an empty string.
 */
function firstWord(sql: string): string {
  return /^[A-Za-z]+/u.exec(stripComments(sql).trimStart())?.[0]?.toUpperCase() ?? "";
}

/**
 * Removes SQL comments and the semicolons between them, so only another statement is left.
 *
 * @param text - What follows the first statement.
 * @returns {string} The text without `--` and `/* *\/` comments and bare semicolons.
 */
function stripComments(text: string): string {
  /* One pass, so whichever comment opens first wins, as in `/* -- *\/ SELECT 1`. */
  return text.replaceAll(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|;/gu, " ");
}
