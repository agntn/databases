interface D1Statement<Statement> {
  bind(...values: readonly unknown[]): Statement;
  all<T>(): Promise<{ results: T[] }>;
  first<T>(): Promise<T | null>;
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
   * @returns {Statement} The native D1 statement, ready for `first`, `all` or `run`.
   */
  prepare(sql: string, params?: readonly unknown[]): Statement;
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
export function createD1<Statement extends D1Statement<Statement>>(binding: {
  readonly prepare: (sql: string) => Statement;
}): D1Client<Statement> {
  const prepare: D1Client<Statement>["prepare"] = (sql, params) => {
    const statement = binding.prepare(sql);
    return params?.length ? statement.bind(...bindValues(params)) : statement;
  };
  return {
    prepare,
    async all<T>(sql: string, params?: readonly unknown[]) {
      return (await prepare(sql, params).all<T>()).results;
    },
    async first<T>(sql: string, params?: readonly unknown[]) {
      return prepare(sql, params).first<T>();
    },
  };
}
