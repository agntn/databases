interface D1Statement<Statement> {
  bind(...values: readonly unknown[]): Statement;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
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

interface BatchClient<Statement, Result> extends D1Client<Statement> {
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

export interface D1Client<Statement> {
  /**
   * @param sql - SQL with optional placeholders.
   * @param params - Values in parameter order.
   * @returns {Promise<T[]>} Every row D1 returns, without the tools' preview limits.
   */
  all<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  /**
   * @param sql - SQL with optional placeholders.
   * @param params - Values in parameter order.
   * @returns {Promise<T | null>} The first row, or `null` if nothing matched.
   */
  first<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<T | null>;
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
 * @returns {D1Client<Statement>} A client that leaves the binding's lifetime to the caller.
 */
export function createD1<Statement extends D1Statement<Statement>, Result>(
  binding: BatchBinding<Statement, Result>,
): BatchClient<Statement, Result>;
export function createD1<Statement extends D1Statement<Statement>>(
  binding: Binding<Statement>,
): D1Client<Statement>;
export function createD1<Statement extends D1Statement<Statement>, Result>(
  binding: Binding<Statement> | BatchBinding<Statement, Result>,
) {
  const prepare: D1Client<Statement>["prepare"] = (sql, params) => {
    const statement = binding.prepare(sql);
    return params?.length ? statement.bind(...bindValues(params)) : statement;
  };
  const client = {
    prepare,
    async all<T>(sql: string, params?: readonly unknown[]) {
      return (await prepare(sql, params).all<T>()).results;
    },
    async first<T>(sql: string, params?: readonly unknown[]) {
      return prepare(sql, params).first<T>();
    },
  };
  if (!("batch" in binding)) return client;
  return {
    ...client,
    async batch(statements: readonly Statement[]) {
      return statements.length === 0 ? [] : binding.batch(statements);
    },
  };
}
