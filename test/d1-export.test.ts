import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
import { exportDatabase } from "../src/export.ts";
import { parseReference } from "../src/core/reference.ts";
import { exportD1 } from "../src/providers/d1/export.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const DATABASE = "11111111-2222-3333-4444-555555555555";
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database`;
const SIGNED = "https://example.com/export.sql?signature=private";
const TARGET = parseReference(`d1:${DATABASE}`);
const request = vi.fn<typeof fetch>();

function destination() {
  const directory = mkdtempSync(join(tmpdir(), "d1-export-"));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, file: join(directory, "dump.sql") };
}

function complete(): Response {
  return Response.json({
    success: true,
    result: { status: "complete", result: { signed_url: SIGNED } },
  });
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

it("polls by bookmark and streams SQL without forwarding the token", async () => {
  const sql = new TextEncoder().encode("CREATE TABLE note(body);\n");
  const cancelled = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(sql);
    },
    cancel: cancelled,
  });
  request
    .mockResolvedValueOnce(
      Response.json({ success: true, result: [{ name: "notes", uuid: DATABASE }] }),
    )
    .mockResolvedValueOnce(
      Response.json(
        { success: true, result: { status: "active", at_bookmark: "b1" } },
        { status: 202 },
      ),
    )
    .mockResolvedValueOnce(complete())
    .mockResolvedValueOnce(new Response(body));

  const dump = exportD1(parseReference(`d1://${ACCOUNT}/notes`));
  try {
    expect(await dump.next()).toEqual({ value: sql, done: false });
  } finally {
    await dump.return(undefined);
  }
  expect(cancelled).toHaveBeenCalledOnce();
  const calls = request.mock.calls.map(([url, init]) => new Request(url, init));
  expect(calls.map((call) => [call.method, call.url, call.headers.get("authorization")])).toEqual([
    ["GET", `${API}?name=notes&per_page=100`, "Bearer cf-test-token"],
    ["POST", `${API}/${DATABASE}/export`, "Bearer cf-test-token"],
    ["POST", `${API}/${DATABASE}/export`, "Bearer cf-test-token"],
    ["GET", SIGNED, null],
  ]);
  expect(await calls[1]?.json()).toEqual({ output_format: "polling" });
  expect(await calls[2]?.json()).toEqual({ output_format: "polling", current_bookmark: "b1" });
  expect(calls[3]?.credentials).toBe("omit");
});

it("downloads an immediately completed export by id without listing databases", async () => {
  const sql = "INSERT INTO note VALUES('café');\n";
  request.mockResolvedValueOnce(complete()).mockResolvedValueOnce(new Response(sql));
  const { file } = destination();
  expect(await exportDatabase(`d1:${DATABASE}`, { file })).toEqual({
    file,
    bytes: Buffer.byteLength(sql),
  });
  expect(readFileSync(file, "utf8")).toBe(sql);
  expect(request.mock.calls.map(([url]) => url)).toEqual([`${API}/${DATABASE}/export`, SIGNED]);
});

it("leaves a file created during download alone", async () => {
  const { directory, file } = destination();
  request.mockResolvedValueOnce(complete()).mockImplementationOnce(async () => {
    writeFileSync(file, "other contents");
    return new Response("BEGIN; COMMIT;");
  });
  await expect(exportDatabase(`d1:${DATABASE}`, { file })).rejects.toMatchObject({
    code: "config",
  });
  expect(readFileSync(file, "utf8")).toBe("other contents");
  expect(readdirSync(directory)).toEqual(["dump.sql"]);
});

it("times out an unfinished export instead of polling indefinitely", async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  request.mockImplementationOnce(async () => {
    deadline.abort();
    return Response.json({ success: true, result: { status: "active", at_bookmark: "b1" } });
  });
  await expect(exportD1(TARGET).next()).rejects.toMatchObject({ code: "timeout", provider: "d1" });
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  { status: "error", error: SIGNED },
  { status: "active" },
  { status: "complete", result: { signed_url: "http://example.com/private" } },
  { status: "complete", success: false, result: { signed_url: SIGNED } },
  { status: "complete" },
])("rejects incomplete or failed jobs before downloading: %j", async (result) => {
  request.mockResolvedValueOnce(Response.json({ success: true, result }));
  const failure = exportD1(TARGET).next();
  await expect(failure).rejects.toMatchObject({ code: "query", provider: "d1" });
  await expect(failure).rejects.not.toThrow("private");
  expect(request).toHaveBeenCalledOnce();
});

it("reports a refused token without echoing the API response", async () => {
  request.mockResolvedValueOnce(
    Response.json({ success: false, errors: [{ message: SIGNED }] }, { status: 403 }),
  );
  const failure = exportD1(TARGET).next();
  await expect(failure).rejects.toMatchObject({ code: "auth" });
  await expect(failure).rejects.not.toThrow("private");
  expect(request).toHaveBeenCalledOnce();
});

it("doesn't write a download error page as SQL", async () => {
  request
    .mockResolvedValueOnce(complete())
    .mockResolvedValueOnce(new Response(SIGNED, { status: 403 }));
  const failure = exportD1(TARGET).next();
  await expect(failure).rejects.toMatchObject({ code: "connection" });
  await expect(failure).rejects.not.toThrow("private");
});

it("doesn't leak the signed URL when the stream fails after the first chunk", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("BEGIN;"));
    },
    pull(controller) {
      controller.error(new Error(SIGNED));
    },
  });
  request.mockResolvedValueOnce(complete()).mockResolvedValueOnce(new Response(body));
  const { directory, file } = destination();
  const failure = exportDatabase(`d1:${DATABASE}`, { file });
  await expect(failure).rejects.toMatchObject({ code: "connection" });
  await expect(failure).rejects.not.toThrow("private");
  await expect(failure).rejects.not.toHaveProperty("cause");
  expect(readdirSync(directory)).toEqual([]);
});

it("stops polling when the caller cancels an active export", async () => {
  const controller = new AbortController();
  const reason = new Error("cancelled");
  request.mockImplementationOnce(async () => {
    controller.abort(reason);
    return Response.json({ success: true, result: { status: "active", at_bookmark: "b1" } });
  });
  await expect(exportD1(TARGET, controller.signal).next()).rejects.toBe(reason);
  expect(request).toHaveBeenCalledOnce();
});
