import type { Param } from "../../core/types.ts";

/** D1 can omit counters. Zero is a reported value. */
export interface D1Meta {
  readonly changes?: number;
  readonly last_row_id?: number;
  readonly rows_read?: number;
  readonly rows_written?: number;
  readonly duration?: number;
}

/** Application SQL, without the inspection tools' preview limits. */
export interface D1Client<Value = Param> {
  /**
   * @param sql - One statement, including writes with RETURNING.
   * @param params - Values in placeholder order.
   * @returns Rows and counters from the same execution.
   */
  query<T = Record<string, unknown>>(
    sql: string,
    params?: readonly Value[],
  ): Promise<{ results: T[]; meta: D1Meta }>;
  /**
   * @param sql - One statement, including writes with RETURNING.
   * @param params - Values in placeholder order.
   * @returns {Promise<T[]>} All rows, or an empty array.
   */
  all<T = Record<string, unknown>>(sql: string, params?: readonly Value[]): Promise<T[]>;
  /**
   * @param sql - One statement.
   * @param params - Values in placeholder order.
   * @returns {Promise<T | null>} The first row, or null if nothing matched.
   */
  first<T = Record<string, unknown>>(sql: string, params?: readonly Value[]): Promise<T | null>;
  /**
   * @param sql - One statement whose rows aren't needed.
   * @param params - Values in placeholder order.
   * @returns {Promise<D1Meta>} Only the metadata D1 reported.
   */
  run(sql: string, params?: readonly Value[]): Promise<D1Meta>;
}
