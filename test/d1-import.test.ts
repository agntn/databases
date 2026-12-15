import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { exportDatabase } from "../src/export.ts";
import { importDatabase } from "../src/import.ts";
import { HOSTILE_LABEL, sqliteFixture } from "./helpers.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-3333-4444-555555555555";
const TARGET = `d1:${DATABASE}`;
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`;
const SIGNED = "https://example.com/upload.sql?signature=private";
const SQL = "CREATE TABLE note(body);\r\nINSERT INTO note VALUES('café');\r\n";
const ETAG = createHash("md5").update(SQL).digest("hex");
const UPLOAD = { filename: "remote.sql", upload_url: SIGNED };
const ACTIVE = { status: "active", success: true, at_bookmark: "b1" };
const COMPLETE = { status: "complete", success: true, result: { num_queries: 2 } };
const request = vi.fn<typeof fetch>();

function source() {
  const directory = mkdtempSync(join(tmpdir(), "d1-import-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "dump.sql");
  writeFileSync(file, SQL);
  return file;
}

function reply(result: unknown, status = 200) {
  return Response.json({ success: true, result }, { status });
}

beforeEach(() => {
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "cf-test-token");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
  vi.stubGlobal("fetch", request);
});

afterEach(() => {
  request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("uploads the exact SQL without the API token, then ingests and polls by bookmark", async () => {
  const file = source();
  let uploaded = "";
  request
    .mockResolvedValueOnce(reply([{ name: "notes", uuid: DATABASE }]))
    .mockImplementationOnce(async () => {
      renameSync(file, `${file}.original`);
      writeFileSync(file, SQL.replace("note", "copy"));
      return reply(UPLOAD);
    })
    .mockImplementationOnce(async (url, init) => {
      uploaded = await new Request(url, init).text();
      return new Response(null, { headers: { ETag: `"${ETAG}"` } });
    })
    .mockResolvedValueOnce(reply(ACTIVE, 202))
    .mockResolvedValueOnce(reply(COMPLETE));

  expect(await importDatabase(`d1://${ACCOUNT}/notes`, { file })).toEqual({
    file,
    bytes: Buffer.byteLength(SQL),
  });
  const calls = request.mock.calls.map(
    ([url, init]) => new Request(url, url === SIGNED ? { ...init, body: null } : init),
  );
  expect(calls.map((call) => [call.method, call.url, call.headers.get("authorization")])).toEqual([
    ["GET", `${API}?name=notes&per_page=100`, "Bearer cf-test-token"],
    ["POST", `${API}/${DATABASE}/import`, "Bearer cf-test-token"],
    ["PUT", SIGNED, null],
    ["POST", `${API}/${DATABASE}/import`, "Bearer cf-test-token"],
    ["POST", `${API}/${DATABASE}/import`, "Bearer cf-test-token"],
  ]);
  expect(await calls[1]?.json()).toEqual({ action: "init", etag: ETAG });
  expect(calls[2]?.credentials).toBe("omit");
  expect(calls[2]?.redirect).toBe("error");
  expect(calls[2]?.headers.get("content-length")).toBe(String(Buffer.byteLength(SQL)));
  expect(uploaded).toBe(SQL);
  expect(await calls[3]?.json()).toEqual({ action: "ingest", etag: ETAG, filename: "remote.sql" });
  expect(await calls[4]?.json()).toEqual({ action: "poll", current_bookmark: "b1" });
});

it("uploads a SQLite export inside D1's transaction even when the child comes first", async () => {
  const { path, dispose } = sqliteFixture();
  onTestFinished(dispose);
  using db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE nodes(id INTEGER PRIMARY KEY, parent INTEGER REFERENCES nodes);
    INSERT INTO nodes VALUES (1, 2), (2, 1);
  `);
  const file = `${path}.sql`;
  const dump = await exportDatabase(path, { file });
  let sql = "";
  request
    .mockResolvedValueOnce(reply(UPLOAD))
    .mockImplementationOnce(async (url, init) => {
      sql = await new Request(url, init).text();
      return new Response(null, { headers: { etag: createHash("md5").update(sql).digest("hex") } });
    })
    .mockResolvedValueOnce(reply(COMPLETE));
  expect(await importDatabase(TARGET, { file })).toEqual(dump);
  const etag = createHash("md5").update(sql).digest("hex");
  const calls = request.mock.calls
    .filter(([url]) => url !== SIGNED)
    .map(([url, init]) => new Request(url, init));
  expect(await calls[0]?.json()).toEqual({ action: "init", etag });
  expect(await calls[1]?.json()).toEqual({ action: "ingest", filename: UPLOAD.filename, etag });

  using restored = new DatabaseSync(":memory:");
  restored.exec("PRAGMA foreign_keys=ON; BEGIN;");
  restored.exec(sql);
  expect(restored.isTransaction).toBe(true);
  restored.exec("COMMIT");
  expect(restored.prepare("SELECT parent FROM nodes WHERE id = 1").get()).toEqual({ parent: 2 });
  expect(restored.prepare("SELECT label FROM items WHERE id = 3").get()).toEqual({
    label: HOSTILE_LABEL,
  });
  expect(restored.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("doesn't upload or ingest twice when D1 has already imported the file at init", async () => {
  request.mockResolvedValueOnce(reply(COMPLETE));
  const file = source();
  await importDatabase(TARGET, { file });
  expect(request.mock.calls.map(([url]) => url)).toEqual([`${API}/${DATABASE}/import`]);
});

it.each([
  { status: "error", error: SIGNED },
  { ...COMPLETE, success: false },
  { status: "active" },
  { filename: "remote.sql" },
  { upload_url: SIGNED },
  { ...UPLOAD, upload_url: "http://example.com/private" },
  { ...UPLOAD, upload_url: "https://private@example.com/" },
])("rejects malformed or failed imports before uploading: %j", async (result) => {
  request.mockResolvedValueOnce(reply(result));
  const failure = importDatabase(TARGET, { file: source() });
  await expect(failure).rejects.toMatchObject({ provider: "d1", code: "query" });
  await expect(failure).rejects.not.toThrow("private");
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  { failure: "HTTP 403", response: new Response(SIGNED, { status: 403, headers: { etag: ETAG } }) },
  { failure: "missing ETag", response: new Response(null) },
  { failure: "wrong ETag", response: new Response(null, { headers: { etag: "wrong" } }) },
  { failure: "network failure", response: new Error(SIGNED) },
])("doesn't ingest or leak the upload URL after $failure", async ({ response }) => {
  request.mockResolvedValueOnce(reply(UPLOAD));
  if (response instanceof Error) request.mockRejectedValueOnce(response);
  else request.mockResolvedValueOnce(response);
  const failure = importDatabase(TARGET, { file: source() });
  await expect(failure).rejects.toMatchObject({ provider: "d1", code: "connection" });
  await expect(failure).rejects.not.toThrow("private");
  expect(request).toHaveBeenCalledTimes(2);
});

it("preserves authentication errors without exposing the API response", async () => {
  request.mockResolvedValueOnce(
    Response.json({ success: false, errors: [{ message: SIGNED }] }, { status: 403 }),
  );
  const failure = importDatabase(TARGET, { file: source() });
  await expect(failure).rejects.toMatchObject({ code: "auth" });
  await expect(failure).rejects.not.toThrow("private");
});

it("stops before ingest when cancelled during upload", async () => {
  const controller = new AbortController();
  const reason = new Error("stop upload");
  const file = source();
  writeFileSync(file, SQL.repeat(3000));
  let stopped = false;
  request.mockResolvedValueOnce(reply(UPLOAD)).mockImplementationOnce(async (url, init) => {
    const reader = new Request(url, init).body?.getReader();
    if (!reader || (await reader.read()).done) throw new Error("Expected an upload");
    controller.abort(reason);
    stopped = await reader.read().then(
      () => false,
      (error: unknown) => error === reason,
    );
    return new Response(null, { headers: { etag: ETAG } });
  });
  const failure = importDatabase(TARGET, { file, signal: controller.signal });
  await expect(failure).rejects.toBe(reason);
  expect(stopped).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
});

it("times out an active import even when init skipped the upload", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  request.mockImplementationOnce(async () => {
    deadline.abort();
    return reply(ACTIVE, 202);
  });
  await expect(importDatabase(TARGET, { file: source() })).rejects.toMatchObject({
    provider: "d1",
    code: "timeout",
  });
  expect(request).toHaveBeenCalledOnce();
});

it("rejects files above the R2 upload limit before contacting D1", async () => {
  const file = source();
  truncateSync(file, 5 * 1024 ** 3 + 1);
  await expect(importDatabase(TARGET, { file })).rejects.toThrow("5 GiB");
  expect(request).not.toHaveBeenCalled();
});
