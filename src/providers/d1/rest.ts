import { DatabasesError, type DatabasesErrorCode } from "../../core/errors.ts";
import { STATEMENT_TIMEOUT_MS } from "../../core/limits.ts";

const API = "https://api.cloudflare.com/client/v4";
export const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;

export interface D1Status {
  readonly success?: boolean;
  readonly errors?: readonly { readonly code?: number; readonly message?: string }[];
  readonly error?: string;
}

interface Envelope<T> extends D1Status {
  readonly result?: T;
}

interface Credentials {
  readonly accountId: string;
  readonly token: string;
}

interface Reply {
  readonly ok: boolean;
  readonly status: number;
  readonly body: unknown;
}

/**
 * Sends one request to the account API.
 *
 * @param credential - Token and account.
 * @param request - Account path, optional POST body and cancellation.
 * @returns {Promise<Reply>} The status and body, under one deadline.
 * @throws {DatabasesError} `timeout` past the deadline, `connection` when nothing answered.
 */
export async function send(
  credential: Credentials,
  request: {
    readonly path: string;
    readonly body: unknown;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Reply> {
  const { path, body, signal } = request;
  const deadline = AbortSignal.timeout(STATEMENT_TIMEOUT_MS);
  const json = body === undefined ? {} : { body: JSON.stringify(body) };
  try {
    const response = await fetch(
      `${API}/accounts/${encodeURIComponent(credential.accountId)}${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Authorization: `Bearer ${credential.token}`,
          "Content-Type": "application/json",
        },
        ...json,
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      },
    );
    const payload: unknown = await response.json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    });
    return { ok: response.ok, status: response.status, body: payload };
  } catch (error) {
    signal?.throwIfAborted();
    throw deadline.aborted
      ? new DatabasesError(`D1 did not answer within ${STATEMENT_TIMEOUT_MS / 1000} s`, {
          code: "timeout",
          provider: "d1",
          cause: error,
        })
      : new DatabasesError(`Can't reach the Cloudflare API: ${String(error)}`, {
          code: "connection",
          provider: "d1",
          cause: error,
        });
  }
}

/**
 * The result of a Cloudflare envelope, or its errors as one failure.
 *
 * @param response - What the API answered.
 * @returns {T} The result.
 * @throws {DatabasesError} `auth` on 401 and 403, `config` on 404, `query` otherwise.
 */
export function readEnvelope<T>(response: Reply): T {
  const envelope = (response.body ?? {}) as Envelope<T>;
  if (
    response.ok &&
    envelope.success !== false &&
    !envelope.errors?.length &&
    envelope.result !== undefined
  ) {
    return envelope.result;
  }
  throw envelopeError(envelope, response.status);
}

/**
 * A failed envelope as one error.
 *
 * @param envelope - Parsed body, empty when it didn't parse.
 * @param status - HTTP status, omitted for a failed SQL statement.
 * @returns {DatabasesError} The error.
 */
export function envelopeError(envelope: D1Status, status?: number): DatabasesError {
  const engineCode = envelope.errors?.[0]?.code ?? status;
  const fallback = status ? `D1 answered HTTP ${status}` : "D1 statement failed";
  return new DatabasesError(reasonOf(envelope) || fallback, {
    code: status ? (STATUS_CODES[status] ?? "query") : "query",
    provider: "d1",
    ...(engineCode === undefined ? {} : { engineCode: String(engineCode) }),
  });
}

/**
 * The errors of an envelope as one line, each cut and cleaned: it is the server's text.
 *
 * @param envelope - Parsed body, empty when it didn't parse.
 * @returns {string} The reasons, or an empty string.
 */
function reasonOf(envelope: D1Status): string {
  const errors = envelope.errors?.length ? envelope.errors : [{ message: envelope.error }];
  return errors
    .slice(0, 5)
    .map((error) => (error.message ?? "").slice(0, 500).replaceAll(/[\p{Cc}\p{Cf}]/gu, " "))
    .filter(Boolean)
    .join("; ");
}

/** HTTP statuses that say more than "the statement failed". */
const STATUS_CODES: Readonly<Record<number, DatabasesErrorCode>> = {
  401: "auth",
  403: "auth",
  404: "config",
};
