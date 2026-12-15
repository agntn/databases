import { setTimeout as delay } from "node:timers/promises";
import { DatabasesError } from "../../core/errors.ts";
import type { DatabaseTarget } from "../../core/reference.ts";
import { D1 } from "./index.ts";

/** D1 can't serve queries while the export runs. */
const POLL_TIMEOUT_MS = 15 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 60 * 60_000;

function downloadUrl(value: string | undefined): string {
  const url = typeof value === "string" && URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password) {
    throw new DatabasesError("D1 returned no usable download link", {
      code: "query",
      provider: "d1",
    });
  }
  return url.href;
}

function activeBookmark(status?: string, bookmark?: string): string {
  if (status !== "active" || typeof bookmark !== "string" || !bookmark) {
    throw new DatabasesError("D1 returned no active export bookmark", {
      code: "query",
      provider: "d1",
    });
  }
  return bookmark;
}

async function poll(target: DatabaseTarget, signal: AbortSignal): Promise<string> {
  const db = new D1(target);
  let bookmark: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const job = await db.pollExport(bookmark, signal).catch((error: unknown) => {
      const code = error instanceof DatabasesError ? error.code : "connection";
      throw new DatabasesError("Can't request the D1 export", { code, provider: "d1" });
    });
    if (!job || job.success === false || job.status === "error") {
      throw new DatabasesError("D1 couldn't export the database", {
        code: "query",
        provider: "d1",
      });
    }
    if (job.status === "complete") return downloadUrl(job.result?.signed_url);
    bookmark = activeBookmark(job.status, job.at_bookmark);
    await delay(1000, undefined, { signal });
  }
}

async function waitForExport(target: DatabaseTarget, signal?: AbortSignal): Promise<string> {
  const deadline = AbortSignal.timeout(POLL_TIMEOUT_MS);
  try {
    return await poll(target, signal ? AbortSignal.any([signal, deadline]) : deadline);
  } catch (error) {
    signal?.throwIfAborted();
    if (!deadline.aborted) throw error;
    throw new DatabasesError("D1 didn't finish exporting within 15 minutes", {
      code: "timeout",
      provider: "d1",
    });
  }
}

/**
 * @param target - D1 database name or id.
 * @param signal - Cancellation.
 * @yields {Uint8Array} SQL from the signed download.
 * @throws {DatabasesError} If D1 fails or the download stops early.
 */
export async function* exportD1(
  target: DatabaseTarget,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const url = await waitForExport(target, signal);
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const download = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    download.throwIfAborted();
    const response = await fetch(url, { signal: download, credentials: "omit", redirect: "error" });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error("Missing SQL dump");
    }
    for await (const chunk of response.body) {
      download.throwIfAborted();
      yield chunk;
    }
    download.throwIfAborted();
  } catch {
    signal?.throwIfAborted();
    throw new DatabasesError("Couldn't download the D1 export", {
      code: timeout.aborted ? "timeout" : "connection",
      provider: "d1",
    });
  }
}
