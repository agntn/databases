import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabasesError } from "./core/errors.ts";
import { parseReference } from "./core/reference.ts";
import { runChild } from "./core/sqlite-protocol.ts";
import { importD1 } from "./providers/d1/import.ts";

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

async function openDump(file: string): Promise<Blob> {
  try {
    const info = await stat(file);
    if (!info.isFile() || !info.size) {
      throw new DatabasesError(`Expected a nonempty SQL file: ${file}`, { code: "config" });
    }
    const source = await openAsBlob(file);
    if ((await source.slice(0, 16).text()) === "SQLite format 3\0") {
      throw new DatabasesError("Expected SQL, not a SQLite database. Run export first.", {
        code: "config",
      });
    }
    return source;
  } catch (error) {
    if (error instanceof DatabasesError) throw error;
    throw new DatabasesError(`Can't read the SQL dump: ${file}`, { code: "config", cause: error });
  }
}

/**
 * D1 owns the transaction. Only unwrap the envelope our SQLite exporter writes.
 * @param source - Original dump.
 * @returns {Promise<Blob>} SQL to hash and upload.
 * @throws {DatabasesError} If the dump stores text as UTF-16 bytes.
 */
async function d1Source(source: Readonly<Blob>): Promise<Blob> {
  const header = "PRAGMA foreign_keys=OFF;\nPRAGMA encoding='UTF-8';\nBEGIN TRANSACTION;\n";
  const footer = "COMMIT;\nPRAGMA foreign_keys=ON;\n";
  const start = await source.slice(0, header.length).text();
  if (start.startsWith("PRAGMA foreign_keys=OFF;\nPRAGMA encoding='UTF-16")) {
    throw new DatabasesError("D1 needs a UTF-8 dump. This one stores text as UTF-16 bytes.", {
      code: "unsupported",
      provider: "d1",
    });
  }
  if (start !== header || (await source.slice(-footer.length).text()) !== footer) return source;
  return new Blob(["PRAGMA defer_foreign_keys=ON;\n", source.slice(header.length, -footer.length)]);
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
  const source = await openDump(file);
  if (target.provider === "sqlite") {
    await runChild(
      { kind: "import", path: target.target, file },
      { signal, timeoutMs: Number.POSITIVE_INFINITY },
    );
  } else {
    await importD1(target, { source: await d1Source(source), signal });
  }
  return { file, bytes: source.size };
}
