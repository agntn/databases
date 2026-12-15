import { afterEach, expect, it, vi } from "vite-plus/test";
import { createD1 } from "../src/providers/d1/http.ts";

const options = {
  accountId: "0123456789abcdef0123456789abcdef",
  databaseId: "11111111-2222-3333-4444-555555555555",
  apiToken: "test-token",
};

afterEach(() => {
  vi.unstubAllGlobals();
});

it("returns the rows of the write without a second request or a preview cut", async () => {
  const rows = Array.from({ length: 51 }, (_, id) => ({ id, title: "a".repeat(501) }));
  const fetch = vi
    .fn()
    .mockResolvedValue(Response.json({ success: true, result: [{ results: rows }] }));
  vi.stubGlobal("fetch", fetch);
  const sql = "DELETE FROM tracks WHERE title <> ? RETURNING id, title";
  const params = ["O'Neil"];
  expect(await createD1(options).all(sql, params)).toEqual(rows);
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `https://api.cloudflare.com/client/v4/accounts/${options.accountId}/d1/database/${options.databaseId}/query`,
    expect.objectContaining({
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ sql, params }),
    }),
  );
});

it("keeps the cost of a scan with its one result", async () => {
  const results = [{ total: 42 }];
  const meta = { rows_read: 3000, rows_written: 0, duration: 0, changes: 0, last_row_id: 0 };
  const response = Response.json({ success: true, result: [{ results, meta }] });
  const fetch = vi.fn().mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetch);
  const db = createD1(options);
  const result = await db.query("SELECT sum(price) AS total FROM tracks WHERE id > ?", [0]);
  expect(result).toEqual({ results, meta });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("distinguishes no match from a write with zero changes", async () => {
  const fetch = vi.fn();
  for (const result of [
    { results: [{ id: 1 }, { id: 2 }] },
    { results: [] },
    {},
    { meta: { changes: 0 } },
    { meta: { rows_written: 0 } },
    { results: [] },
  ]) {
    fetch.mockResolvedValueOnce(Response.json({ success: true, result: [result] }));
  }
  vi.stubGlobal("fetch", fetch);
  const db = createD1(options);
  expect(await db.first("SELECT id FROM tracks ORDER BY id")).toEqual({ id: 1 });
  const sql = "UPDATE tracks SET title = 'Live' WHERE id = 0";
  expect(await db.first(`${sql} RETURNING id`)).toBeNull();
  expect(await db.all(`${sql} RETURNING id`)).toEqual([]);
  expect(await db.run(sql)).toEqual({ changes: 0 });
  expect(await db.query(sql)).toEqual({ results: [], meta: { rows_written: 0 } });
  expect(await db.query("SELECT 1 WHERE 0")).toEqual({ results: [], meta: {} });
});

it("refuses a second statement before either write reaches D1", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const db = createD1(options);
  const write = "UPDATE tracks SET title = 'It''s; live'; /* -- */";
  for (const method of ["run", "first", "all", "query"] as const) {
    await expect(db[method](`${write} -- ;\nDELETE FROM tracks`)).rejects.toMatchObject({
      code: "refused",
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValue(Response.json({ success: true, result: [{ meta: { changes: 1 } }] }));
  expect(await db.run(`${write} -- ;`)).toEqual({ changes: 1 });
});

it("keeps the D1 failure code whether the envelope or statement reports it", async () => {
  const errors = [{ code: 7500, message: "D1_ERROR:\nmissing table" }];
  const failed = { success: false };
  for (const body of [{ errors, result: [failed] }, { result: [{ ...failed, errors }] }]) {
    vi.stubGlobal("fetch", async () => Response.json({ success: true, ...body }));
    await expect(createD1(options).run("DELETE FROM missing")).rejects.toMatchObject({
      code: "query",
      engineCode: "7500",
      message: "D1_ERROR: missing table",
    });
  }
});

it("keeps the deadline while reading the body and treats malformed JSON separately", async () => {
  const controller = new AbortController();
  using timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
  const stream = new ReadableStream({
    start(reader) {
      controller.signal.addEventListener("abort", () => reader.error(controller.signal.reason));
    },
  });
  vi.stubGlobal("fetch", async () => new Response(stream));
  const pending = createD1(options).first("SELECT 1");
  await Promise.resolve();
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "timeout" });
  timeout.mockRestore();
  vi.stubGlobal("fetch", async () => new Response("not JSON", { status: 403 }));
  await expect(createD1(options).first("SELECT 1")).rejects.toMatchObject({ code: "auth" });
});

it("rejects failed statements even in a successful HTTP response", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ success: true, result: [{ success: false }] }),
  );
  await expect(createD1(options).run("DELETE FROM missing")).rejects.toMatchObject({
    code: "query",
  });
});
