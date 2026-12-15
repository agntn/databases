import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DatabasesError } from "../../core/errors.ts";
import type { DatabaseTarget } from "../../core/reference.ts";
import { D1 } from "./index.ts";

export interface ImportSource {
  readonly size: number;
  readonly stream: () => AsyncIterable<Uint8Array>;
}

const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;
const IMPORT_TIMEOUT_MS = 60 * 60_000;

async function checksum(source: ImportSource, signal: AbortSignal): Promise<string> {
  const hash = createHash("md5");
  try {
    for await (const chunk of source.stream()) {
      signal.throwIfAborted();
      hash.update(chunk);
    }
  } catch {
    signal.throwIfAborted();
    throw new DatabasesError("Couldn't read the SQL file for D1", {
      code: "config",
      provider: "d1",
    });
  }
  return hash.digest("hex");
}

function uploadUrl(link: string): string {
  const url = typeof link === "string" && URL.parse(link);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new DatabasesError("D1 returned no usable upload link", {
      code: "query",
      provider: "d1",
    });
  }
  return url.href;
}

function uploadBody(
  chunks: Readonly<AsyncIterator<Uint8Array>>,
  signal: AbortSignal,
): ReadableStream<Uint8Array> {
  return new ReadableStream(
    {
      async pull(controller) {
        signal.throwIfAborted();
        const chunk = await chunks.next();
        signal.throwIfAborted();
        if (chunk.done) controller.close();
        else controller.enqueue(chunk.value);
      },
      async cancel() {
        await chunks.return?.();
      },
    },
    { highWaterMark: 0 },
  );
}

async function upload(
  link: string,
  options: { readonly source: ImportSource; readonly etag: string; readonly signal: AbortSignal },
): Promise<void> {
  const url = uploadUrl(link);
  const { source, etag, signal } = options;
  const chunks = source.stream()[Symbol.asyncIterator]();
  let response: Response;
  try {
    const request: RequestInit & { duplex: "half" } = {
      method: "PUT",
      headers: { "Content-Length": String(source.size) },
      body: uploadBody(chunks, signal),
      duplex: "half",
      credentials: "omit",
      redirect: "error",
      signal,
    };
    response = await fetch(url, request);
    await response.body?.cancel();
  } catch {
    signal.throwIfAborted();
    throw new DatabasesError("Couldn't upload the SQL file to R2", {
      code: "connection",
      provider: "d1",
    });
  } finally {
    await chunks.return?.();
  }
  if (response.status !== 200) {
    throw new DatabasesError(`R2 refused the upload (HTTP ${response.status})`, {
      code: "connection",
      provider: "d1",
    });
  }
  const received = response.headers.get("etag");
  if (received !== etag && received !== `"${etag}"`) {
    throw new DatabasesError("The R2 ETag doesn't match the SQL file", {
      code: "connection",
      provider: "d1",
    });
  }
}

async function ingest(
  target: DatabaseTarget,
  options: { readonly source: ImportSource; readonly signal: AbortSignal },
): Promise<void> {
  const { source, signal } = options;
  const etag = await checksum(source, signal);
  const db = new D1(target);
  let job = await db.importStep({ action: "init", etag }, signal);
  if (job.upload_url !== undefined) {
    const { filename } = job;
    if (typeof filename !== "string" || !filename) {
      throw new DatabasesError("D1 returned no upload filename", { code: "query", provider: "d1" });
    }
    await upload(job.upload_url, { source, etag, signal });
    job = await db.importStep({ action: "ingest", etag, filename }, signal);
  }
  while (job.status !== "complete") {
    const bookmark = job.at_bookmark;
    if (job.status !== "active" || typeof bookmark !== "string" || !bookmark) {
      throw new DatabasesError("D1 returned no active import bookmark", {
        code: "query",
        provider: "d1",
      });
    }
    await delay(1000, undefined, { signal });
    job = await db.importStep({ action: "poll", current_bookmark: bookmark }, signal);
  }
}

/**
 * @param target - D1 database name or id.
 * @param options - SQL to upload and an optional cancellation signal.
 * @returns {Promise<void>} Resolves when D1 reports completion.
 * @throws {DatabasesError} If the upload fails or D1 doesn't confirm the import.
 */
export async function importD1(
  target: DatabaseTarget,
  options: {
    readonly source: ImportSource;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<void> {
  const { source, signal } = options;
  signal?.throwIfAborted();
  if (source.size > MAX_UPLOAD_BYTES) {
    throw new DatabasesError("D1 accepts SQL files up to 5 GiB", {
      code: "config",
      provider: "d1",
    });
  }
  const deadline = AbortSignal.timeout(IMPORT_TIMEOUT_MS);
  try {
    await ingest(target, {
      source,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (!deadline.aborted) throw error;
    throw new DatabasesError("D1 didn't confirm the import within an hour", {
      code: "timeout",
      provider: "d1",
    });
  }
}
