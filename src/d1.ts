export interface D1Client<Statement> {
  /**
   * @param sql - SQL with optional `?` or numbered `?1` placeholders.
   * @param params - Values in parameter order.
   * @returns {Statement} The native D1 statement, ready for `first`, `all` or `run`.
   */
  prepare(sql: string, params?: readonly unknown[]): Statement;
}

/**
 * Use the Worker's own binding for application SQL, including writes.
 *
 * @param binding - The current Worker's `env.DB` or a live Wrangler proxy's binding.
 * @returns {D1Client<Statement>} A client that leaves the binding's lifetime to the caller.
 */
export function createD1<
  Statement extends { bind(...values: readonly unknown[]): Statement },
>(binding: { readonly prepare: (sql: string) => Statement }): D1Client<Statement> {
  return {
    prepare(sql, params) {
      const statement = binding.prepare(sql);
      return params?.length ? statement.bind(...params) : statement;
    },
  };
}
