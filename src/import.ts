import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabasesError } from "./core/errors.ts";
import { parseReference } from "./core/reference.ts";
import { runChild } from "./core/sqlite-protocol.ts";
import { importD1, type ImportSource } from "./providers/d1/import.ts";

export interface ImportOptions {
  /** A trusted SQL dump, not the database file itself. */
  readonly file: string;
  readonly signal?: AbortSignal | undefined;
}

export interface DatabaseImport {
  readonly file: string;
  /** Size of the original file, including any transaction wrapper. */
  readonly bytes: number;
}

const HEADER = "PRAGMA foreign_keys=OFF;\nPRAGMA encoding='UTF-8';\nBEGIN TRANSACTION;\n";
const FOOTER = "COMMIT;\nPRAGMA foreign_keys=ON;\n";

interface Dump extends DatabaseImport {
  readonly start: string;
  readonly wrapped: boolean;
  readonly modified: number;
}

function readError(file: string, cause: unknown): DatabasesError {
  return new DatabasesError(`Can't read the SQL dump: ${file}`, { code: "config", cause });
}

async function inspectDump(file: string, handle: Readonly<FileHandle>): Promise<Dump> {
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size) {
      throw new DatabasesError(`Expected a nonempty SQL file: ${file}`, { code: "config" });
    }
    const header = Buffer.alloc(HEADER.length);
    await handle.read(header, 0, header.length, 0);
    const start = header.toString();
    if (start.startsWith("SQLite format 3\0")) {
      throw new DatabasesError("Expected SQL, not a SQLite database. Run export first.", {
        code: "config",
      });
    }
    const footer = Buffer.alloc(FOOTER.length);
    if (start === HEADER && info.size >= HEADER.length + FOOTER.length) {
      await handle.read(footer, 0, footer.length, info.size - footer.length);
    }
    return {
      file,
      bytes: info.size,
      modified: info.mtimeMs,
      start,
      wrapped: footer.toString() === FOOTER,
    };
  } catch (error) {
    if (error instanceof DatabasesError) throw error;
    throw readError(file, error);
  }
}

/**
 * D1 owns the transaction. Only unwrap the envelope our SQLite exporter writes.
 * @param dump - Source file and its original size.
 * @param handle - Keep the inspected file open through both passes.
 * @returns {ImportSource} The same bytes for hashing and upload.
 * @throws {DatabasesError} If the dump stores text as UTF-16 bytes.
 */
function d1Source(dump: Dump, handle: Readonly<FileHandle>): ImportSource {
  if (dump.start.startsWith("PRAGMA foreign_keys=OFF;\nPRAGMA encoding='UTF-16")) {
    throw new DatabasesError("D1 needs a UTF-8 dump. This one stores text as UTF-16 bytes.", {
      code: "unsupported",
      provider: "d1",
    });
  }
  const start = dump.wrapped ? HEADER.length : 0;
  const end = dump.bytes - (dump.wrapped ? FOOTER.length : 0);
  const prefix = dump.wrapped ? "PRAGMA defer_foreign_keys=ON;\n" : "";
  return {
    size: prefix.length + end - start,
    async *stream() {
      if (prefix) yield Buffer.from(prefix);
      for (let offset = start; offset < end;) {
        const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) throw new Error("The SQL dump ended early");
        yield chunk.subarray(0, bytesRead);
        offset += bytesRead;
      }
      const info = await handle.stat();
      if (info.size !== dump.bytes || info.mtimeMs !== dump.modified) {
        throw new Error("The SQL dump changed during import");
      }
    },
  };
}

/**
 * Run a trusted dump. Cancelling a D1 poll doesn't cancel the import on Cloudflare.
 * @param reference - SQLite or D1 connection.
 * @param options - Source file and cancellation.
 * @returns {Promise<DatabaseImport>} Absolute path and size of the input file.
 * @throws {DatabasesError} If the file can't be read or imported.
 */
export async function importDatabase(
  reference: string,
  options: ImportOptions,
): Promise<DatabaseImport> {
  if (typeof reference !== "string" || typeof options?.file !== "string" || !options.file.trim()) {
    throw new DatabasesError("Give a database and a SQL file to import", { code: "config" });
  }
  const target = parseReference(reference);
  if (target.provider !== "sqlite" && target.provider !== "d1") {
    throw new DatabasesError("SQL import is available for SQLite and D1 only", {
      code: "unsupported",
      provider: target.provider,
    });
  }
  const { signal } = options;
  signal?.throwIfAborted();
  const file = resolve(options.file);
  await using handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK).catch(
    (error: unknown) => {
      throw readError(file, error);
    },
  );
  const dump = await inspectDump(file, handle);
  if (target.provider === "sqlite") {
    await runChild(
      { kind: "import", path: target.target, fd: handle.fd },
      { signal, timeoutMs: Number.POSITIVE_INFINITY },
    );
  } else {
    await importD1(target, { source: d1Source(dump, handle), signal });
  }
  return { file, bytes: dump.bytes };
}
