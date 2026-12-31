import { DatabasesError } from "../../core/errors.ts";
import {
  alreadyApplied,
  type AppliedMigration,
  checkMigration,
  createMigrationTable,
  MIGRATION_TABLE,
  type MigrationScript,
  recordMigration,
} from "../../core/migration-table.ts";
import { quoteIdentifier } from "../../core/provider.ts";
import type { D1Client, D1Meta } from "./client.ts";

const counters = ["rows_read", "rows_written", "duration"] as const;
type Counter = (typeof counters)[number];

/** Never forward SQL to a caller's own record() implementation. */
const observers = new WeakMap<Readonly<D1Costs>, (sql: string) => void>();

class Repeats {
  readonly #groups = new Map<string, { firstCall: number; calls: number }>();
  #skipped = 0;

  add(sql: string, call: number) {
    if (sql.length > 4096) {
      this.#skipped++;
      return;
    }
    const group = this.#groups.get(sql);
    if (group) group.calls++;
    else if (this.#groups.size < 64) this.#groups.set(sql, { firstCall: call, calls: 1 });
    else this.#skipped++;
  }

  snapshot() {
    const groups = [];
    for (const group of this.#groups.values()) {
      if (group.calls > 1) groups.push({ ...group });
    }
    return { groups, skipped: this.#skipped };
  }
}

/** Keep one per request, even when requests share a binding. */
export class D1Costs {
  #calls = 0;
  #statements = 0;
  readonly #totals = { rows_read: 0, rows_written: 0, duration: 0 };
  readonly #incomplete = new Set<Counter>();
  readonly #repeats?: Repeats;

  /** @param options - Set `repeats` to spot separate calls with identical SQL. */
  constructor(options?: { readonly repeats?: boolean }) {
    if (options?.repeats) {
      const repeats = new Repeats();
      this.#repeats = repeats;
      observers.set(this, (sql) => repeats.add(sql, this.#calls));
    }
  }

  /** @returns {object} Totals in D1's units, with any partial sums named in `incomplete`. */
  snapshot() {
    return {
      calls: this.#calls,
      statements: this.#statements,
      ...this.#totals,
      incomplete: [...this.#incomplete],
      ...(this.#repeats && { repeats: this.#repeats.snapshot() }),
    };
  }

  /** @param result - One native D1 result or a whole batch, not just its metadata. */
  record(
    result: { readonly meta?: D1Meta; readonly results?: readonly unknown[] } | readonly unknown[],
  ) {
    if (Array.isArray(result)) {
      if (!result.length) return;
      for (const entry of result) this.#add(entry);
    } else {
      this.#add(result);
    }
    this.#calls++;
  }

  #add(result: unknown) {
    this.#statements++;
    const meta =
      typeof result === "object" && result !== null && "meta" in result ? result.meta : undefined;
    for (const key of counters) {
      const value: unknown =
        typeof meta === "object" && meta !== null ? Reflect.get(meta, key) : undefined;
      if (typeof value === "number") this.#totals[key] += value;
      else this.#incomplete.add(key);
    }
  }
}

interface D1Statement<Statement> {
  bind(...values: readonly unknown[]): Statement;
  all<T>(): Promise<{ results: T[]; meta?: D1Meta }>;
  first<T>(): Promise<T | null>;
  run(): Promise<{ meta: D1Meta }>;
}

const prepared = new WeakMap<object, { statement: object; sql: string }>();

function track<Statement extends D1Statement<Statement>>(statement: Statement, sql: string) {
  const tracked: Statement = new Proxy(statement, {
    get(target, key): unknown {
      if (key === "bind") {
        return (...values: readonly unknown[]) => track(target.bind(...values), sql);
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  prepared.set(tracked, { statement, sql });
  return tracked;
}

function unpack<Statement extends object>(statements: readonly Statement[]) {
  let native: Statement[] | undefined;
  let queries: Set<string> | undefined;
  for (const [index, statement] of statements.entries()) {
    const entry = prepared.get(statement);
    if (!entry) continue;
    native ??= statements.slice();
    native[index] = entry.statement as Statement;
    queries ??= new Set();
    queries.add(entry.sql);
  }
  return { native: native ?? statements, queries };
}

declare const row: unique symbol;

type BindValues<S> = S extends { bind(...values: infer Values): unknown } ? Values : never;

type Prepared<Statement, Row> = {
  readonly [row]?: Row;
  bind(...values: BindValues<Statement>): Prepared<Statement, Row>;
} & Statement;

interface Binding<Statement> {
  readonly prepare: (sql: string) => Statement;
}

type BatchBinding<Statement, Result> = Binding<Statement> &
  Readonly<{
    batch(statements: readonly Statement[]): Promise<Result[]>;
  }>;

type BatchResults<Statements extends readonly unknown[], Result> = {
  [K in keyof Statements]: Omit<Result, "results"> & {
    results: Statements[K] extends { readonly [row]?: infer T } ? T[] : unknown[];
  };
};

interface BatchClient<Statement, Result> extends BindingClient<Statement> {
  /**
   * D1 rolls back the whole batch if one statement fails.
   *
   * @param statements - Bound statements in execution order.
   * @returns {Promise<BatchResults>} One native result per statement.
   */
  batch<const Statements extends readonly Statement[]>(
    statements: Statements,
  ): Promise<BatchResults<Statements, Result>>;
}

export interface BindingClient<Statement> extends D1Client<unknown> {
  /**
   * @param sql - SQL with optional `?` or numbered `?1` placeholders.
   * @param params - Values in parameter order.
   * @returns {Prepared} The native statement with its batch row type.
   */
  prepare<T = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Prepared<Statement, T>;
}

/**
 * D1 enumerates elements. A DataView has none.
 *
 * @param params - Values for one statement.
 * @returns {readonly unknown[]} The original list unless a view needs a byte index.
 */
function bindValues(params: readonly unknown[]): readonly unknown[] {
  let converted: unknown[] | undefined;
  for (const [index, value] of params.entries()) {
    if (ArrayBuffer.isView(value) && !(value instanceof Uint8Array)) {
      converted ??= params.slice();
      converted[index] = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
  }
  return converted ?? params;
}

/**
 * Use the Worker's own binding for application SQL, including writes.
 *
 * @param binding - The current Worker's `env.DB` or a live Wrangler proxy's binding.
 * @param costs - Optional totals for calls through this client.
 * @returns {BindingClient<Statement>} A client that leaves the binding's lifetime to the caller.
 */
export function createD1<Statement extends D1Statement<Statement>, Result>(
  binding: BatchBinding<Statement, Result>,
  costs?: Readonly<D1Costs>,
): BatchClient<Statement, Result>;
export function createD1<Statement extends D1Statement<Statement>>(
  binding: Binding<Statement>,
  costs?: Readonly<D1Costs>,
): BindingClient<Statement>;
export function createD1<Statement extends D1Statement<Statement>, Result>(
  binding: Binding<Statement> | BatchBinding<Statement, Result>,
  costs?: Readonly<D1Costs>,
) {
  const observe = costs && observers.get(costs);
  const prepare = (sql: string, params?: readonly unknown[]) => {
    const statement = binding.prepare(sql);
    return params?.length ? statement.bind(...bindValues(params)) : statement;
  };
  async function all<T>(sql: string, params?: readonly unknown[]) {
    const result = await prepare(sql, params).all<T>();
    costs?.record(result);
    observe?.(sql);
    return result;
  }
  const client = {
    prepare,
    async query<T>(sql: string, params?: readonly unknown[]) {
      const { results, meta } = await all<T>(sql, params);
      return { results, meta: meta ?? {} };
    },
    async run(sql: string, params?: readonly unknown[]) {
      const result = await prepare(sql, params).run();
      costs?.record(result);
      observe?.(sql);
      return result.meta;
    },
    async all<T>(sql: string, params?: readonly unknown[]) {
      return (await all<T>(sql, params)).results;
    },
    async first<T>(sql: string, params?: readonly unknown[]) {
      if (costs) return (await all<T>(sql, params)).results[0] ?? null;
      return prepare(sql, params).first<T>();
    },
  };
  if (!("batch" in binding)) return client;
  return {
    ...client,
    prepare: observe
      ? (sql: string, params?: readonly unknown[]) => track(prepare(sql, params), sql)
      : prepare,
    async batch(statements: readonly Statement[]) {
      if (statements.length === 0) return [];
      const { native, queries } = unpack(statements);
      const results = await binding.batch(native);
      costs?.record(results);
      if (observe && queries) for (const sql of queries) observe(sql);
      return results;
    },
  };
}

export interface ApplyMigrationsOptions {
  /** A separate history table for this package. */
  readonly table: string;
  /** Trusted SQL in application order, as returned by `readMigrations`. */
  readonly files: readonly Omit<MigrationScript, "appliedAt">[];
}

interface MigrationClient<Statement> extends Pick<D1Client, "all"> {
  prepare(sql: string, params?: readonly unknown[]): Statement;
  batch(statements: readonly Statement[]): Promise<unknown>;
}

async function history(db: Pick<D1Client, "all">, table: string) {
  const found = await db.all(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ? COLLATE NOCASE",
    [table],
  );
  const recorded = new Map<string, string>();
  if (found.length) {
    const rows = await db.all<{ name: string; checksum: string }>(
      `SELECT name, checksum FROM ${quoteIdentifier(table)}`,
    );
    for (const { name, checksum } of rows) recorded.set(name, checksum);
  }
  return recorded;
}

async function pendingMigrations(
  files: ApplyMigrationsOptions["files"],
  recorded: ReadonlyMap<string, string>,
) {
  const names = new Set<string>();
  const pending: MigrationScript[] = [];
  const encoder = new TextEncoder();
  for (const { name, sql, checksum } of files) {
    const script = { name, sql, checksum, appliedAt: new Date().toISOString() };
    checkMigration(script);
    if (names.has(name)) {
      throw new DatabasesError(`Duplicate migration: ${name}`, { code: "config" });
    }
    names.add(name);
    const applied = alreadyApplied(script, recorded.get(name));
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(sql));
    if (new Uint8Array(digest).toHex() !== checksum) {
      throw new DatabasesError(`${name} doesn't match its bundled checksum`, { code: "refused" });
    }
    if (!applied) pending.push(script);
  }
  return pending;
}

function checkTable(table: string) {
  if (
    typeof table !== "string" ||
    !/^[a-zA-Z_]\w*$/u.test(table) ||
    table.toLowerCase() === "d1_migrations" ||
    table.toLowerCase() === MIGRATION_TABLE
  ) {
    throw new DatabasesError("Choose a separate migration table, such as reviews_history", {
      code: "config",
    });
  }
}

/**
 * Claim the file name before either Worker can run its SQL.
 *
 * @param db - A binding client with `batch()`.
 * @param options - The package's history table and bundled files.
 * @returns {Promise<object>} Only the migrations this call applied.
 * @throws {DatabasesError} `config` for a reserved table or duplicate name.
 * @throws {DatabasesError} `query` for a malformed file, `refused` for a checksum mismatch.
 */
export async function applyMigrations<Statement>(
  db: Readonly<MigrationClient<Statement>>,
  options: ApplyMigrationsOptions,
): Promise<{ applied: readonly AppliedMigration[] }> {
  const { table, files } = options;
  checkTable(table);
  const applied: AppliedMigration[] = [];
  if (!files.length) return { applied };
  let recorded = await history(db, table);
  const pending = await pendingMigrations(files, recorded);
  const quoted = quoteIdentifier(table);
  const insert = recordMigration("?", quoted);
  for (const script of pending) {
    const { name, checksum, appliedAt, sql } = script;
    if (alreadyApplied(script, recorded.get(name))) continue;
    const batch: Statement[] = [];
    if (!recorded.size && !applied.length) batch.push(db.prepare(createMigrationTable(quoted)));
    batch.push(db.prepare(insert, [name, checksum, appliedAt]), db.prepare(sql));
    try {
      await db.batch(batch);
      applied.push({ name, checksum, appliedAt });
    } catch (error) {
      recorded = await history(db, table);
      if (!alreadyApplied(script, recorded.get(name))) throw error;
    }
  }
  return { applied };
}
