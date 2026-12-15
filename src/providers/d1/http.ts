import { DatabasesError } from "../../core/errors.ts";
import type { Param } from "../../core/types.ts";
import { type D1Status, envelopeError, readEnvelope, send, UUID } from "./rest.ts";
import type { D1Client, D1Meta } from "./client.ts";

export interface D1HttpOptions {
  readonly accountId: string;
  readonly databaseId: string;
  readonly apiToken: string;
}

interface QueryResult<T> extends D1Status {
  readonly results?: T[];
  readonly meta?: D1Meta;
}

/** Quoted semicolons are data. Doubled quotes start an adjacent span. */
const SQL_TOKEN =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'[^']*'|"[^"]*"|`[^`]*`|\[[^\]]*\]|;|[^\t\n\f\r ]/gu;

function checkSingle(sql: string): void {
  if (!sql.includes(";")) return;
  let ended = false;
  for (const [token] of sql.matchAll(SQL_TOKEN)) {
    if (token.startsWith("--") || token.startsWith("/*")) continue;
    if (token === ";") {
      ended = true;
    } else if (ended) {
      throw new DatabasesError("Send one D1 statement per HTTP call", {
        code: "refused",
        provider: "d1",
      });
    }
  }
}

/**
 * @param options - Cloudflare account, database UUID and API token.
 * @returns {D1Client} A client for trusted application SQL over HTTP.
 * @throws {DatabasesError} If either identifier has the wrong format.
 */
export function createD1(options: D1HttpOptions): D1Client {
  if (!/^[\da-f]{32}$/iu.test(options.accountId) || !UUID.test(options.databaseId)) {
    throw new DatabasesError("D1 needs a 32-digit hexadecimal account ID and a database UUID", {
      code: "config",
      provider: "d1",
    });
  }
  const credential = { accountId: options.accountId, token: options.apiToken };
  const path = `/d1/database/${options.databaseId}/query`;

  async function query<T>(sql: string, params: readonly Param[] = []): Promise<QueryResult<T>> {
    checkSingle(sql);
    const response = await send(credential, { path, body: { sql, params } });
    const results = readEnvelope<readonly QueryResult<T>[]>(response);
    const result = results?.[0];
    if (!result || results.length !== 1) {
      throw new DatabasesError("Expected one successful D1 statement result", {
        code: "query",
        provider: "d1",
      });
    }
    if (result.success === false || result.errors?.length || result.error) {
      throw envelopeError(result);
    }
    return result;
  }

  return {
    async query<T>(sql: string, params?: readonly Param[]) {
      const { results, meta } = await query<T>(sql, params);
      return { results: results ?? [], meta: meta ?? {} };
    },
    async all<T>(sql: string, params?: readonly Param[]) {
      return (await query<T>(sql, params)).results ?? [];
    },
    async first<T>(sql: string, params?: readonly Param[]) {
      return (await query<T>(sql, params)).results?.[0] ?? null;
    },
    async run(sql, params) {
      return (await query(sql, params)).meta ?? {};
    },
  };
}
