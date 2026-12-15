import { createWriteStream, lstatSync } from "node:fs";
import { link, mkdtemp, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { DatabasesError } from "./core/errors.ts";
import { parseReference, type DatabaseTarget } from "./core/reference.ts";
import { runChild } from "./core/sqlite-protocol.ts";
import { exportD1 } from "./providers/d1/export.ts";

export interface ExportOptions {
  /** A new file in an existing directory. */
  readonly file: string;
  readonly signal?: AbortSignal | undefined;
}

export interface DatabaseExport {
  /** Absolute path to the finished dump. */
  readonly file: string;
  readonly bytes: number;
}

async function writeDump(target: DatabaseTarget, options: ExportOptions): Promise<void> {
  const { file, signal } = options;
  if (target.provider === "sqlite") {
    await runChild(
      { kind: "export", path: target.target, file },
      { signal, timeoutMs: Number.POSITIVE_INFINITY },
    );
    return;
  }
  await pipeline(
    (context) => exportD1(target, context?.signal),
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal },
  );
}

function fileError(error: unknown, file: string): DatabasesError {
  if (error instanceof DatabasesError) return error;
  const code = error instanceof Error && "code" in error ? String(error.code) : undefined;
  const reason = code === "EEXIST" ? "File already exists" : "Can't write the SQL dump";
  return new DatabasesError(`${reason}: ${file}${code ? ` (${code})` : ""}`, {
    code: "config",
    cause: error,
  });
}

function directoryPath(file: string): boolean {
  return file.endsWith("/") || file.endsWith(sep) || [".", ".."].includes(basename(file));
}

function exportTarget(reference: string, options: ExportOptions): DatabaseTarget {
  if (typeof reference !== "string" || typeof options?.file !== "string" || !options.file.trim()) {
    throw new DatabasesError("Give a database and a new file for the SQL dump", { code: "config" });
  }
  if (directoryPath(options.file)) {
    throw new DatabasesError("Give a filename, not a directory", { code: "config" });
  }
  const target = parseReference(reference);
  if (target.provider !== "sqlite" && target.provider !== "d1") {
    throw new DatabasesError("SQL export is available for SQLite and D1 only", {
      code: "unsupported",
      provider: target.provider,
    });
  }
  return target;
}

/**
 * Publish the dump only when the last byte lands.
 * @param reference - SQLite or D1 connection.
 * @param options - Destination and cancellation.
 * @returns {Promise<DatabaseExport>} File path and size.
 * @throws {DatabasesError} If the export fails.
 */
export async function exportDatabase(
  reference: string,
  options: ExportOptions,
): Promise<DatabaseExport> {
  const target = exportTarget(reference, options);
  const { signal } = options;
  signal?.throwIfAborted();
  const file = resolve(options.file);
  try {
    if (lstatSync(file, { throwIfNoEntry: false })) {
      throw new DatabasesError(`File already exists: ${file}`, { code: "config" });
    }
    const directory = await mkdtemp(join(dirname(file), ".databases-"));
    try {
      const temporary = join(directory, "dump.sql");
      await writeDump(target, { file: temporary, signal });
      const { size } = await stat(temporary);
      signal?.throwIfAborted();
      await link(temporary, file);
      return { file, bytes: size };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw fileError(error, file);
  }
}
