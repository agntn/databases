import { ToolInputError, wireSchema } from "@agntn/tools";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { afterAll, describe, expect, it, vi } from "vite-plus/test";

/** Compiled OMP injects no TUI barrel, so loading it has to fail the test. */
vi.mock("@oh-my-pi/pi-coding-agent/tui", () => {
  throw new Error("The OMP host does not inject the TUI barrel");
});

import databasesExtension from "../extensions/omp/databases.ts";
import { databasesTools, queryTool } from "../src/tools.ts";
import { ompTestThemes, ompToolContext, registerOmpExtension } from "./fixtures/omp-host.ts";
import { sqliteFixture } from "./helpers.ts";

const CONTROL_BYTES = /\p{Cc}/u;
const fixture = sqliteFixture();

afterAll(() => {
  fixture.dispose();
});

async function tool(name: string): Promise<ToolDefinition> {
  return (await registerOmpExtension(databasesExtension)).tool(name);
}

/** Wide enough that no line in these tests wraps. */
const WIDTH = 200;

/**
 * The rows OMP reads from a renderer, joined the way they stack on screen.
 *
 * @param component - What the renderer returned.
 * @returns {string} One row per line.
 */
function rendered(component: unknown): string {
  return (component as { render: (width: number) => readonly string[] }).render(WIDTH).join("\n");
}

describe("omp databases extension", () => {
  it("registers every tool with the approval its effect asks for", async () => {
    const host = await registerOmpExtension(databasesExtension);

    expect([...host.tools.keys()]).toEqual(databasesTools.map((definition) => definition.name));
    expect(host.labels).toEqual(["Databases"]);
    expect(host.tool("databases_query").approval).toBe("read");
    expect(host.tool("databases_execute").approval).not.toBe("read");
    expect(host.tool("databases_export").approval).not.toBe("read");
    expect(host.tool("databases_import").approval).not.toBe("read");
  });

  it("hands OMP the shared schema and refuses what it rejects", async () => {
    const query = await tool("databases_query");
    const outcome = async (args: Record<string, unknown>): Promise<string> =>
      Promise.resolve(query.execute("call-1", args, undefined, undefined, ompToolContext)).then(
        () => "ran",
        (error: unknown) => (error instanceof ToolInputError ? "invalid" : "failed"),
      );

    expect(query.parameters).toEqual(wireSchema(queryTool));
    expect(await outcome({ database: fixture.path, sql: "SELECT 1" })).toBe("ran");
    expect(await outcome({ database: fixture.path, sql: "SELECT 1", limit: 0 })).toBe("invalid");
    expect(await outcome({ database: fixture.path })).toBe("invalid");
  });

  it.each(Object.entries(ompTestThemes))(
    "draws the database and the start of the statement on %s",
    async (_host, theme) => {
      const query = await tool("databases_query");

      const text = rendered(
        query.renderCall?.(
          { database: "shop", sql: `SELECT\n  *\nFROM ${"t".repeat(100)}` },
          { expanded: false, isPartial: false },
          theme,
        ),
      );

      expect(text).toBe(
        `success(status.done) accent(Query Database): muted(shop SELECT * FROM ${"t".repeat(46)}…)`,
      );
    },
  );

  it("sanitizes model arguments in renderCall", async () => {
    const query = await tool("databases_query");

    const text = rendered(
      query.renderCall?.(
        { database: "\u001B]0;evil\u0007shop\u202E", sql: "SELECT 1" },
        { expanded: false, isPartial: false },
        ompTestThemes["OMP 19.2"],
      ),
    );

    expect(text).not.toMatch(CONTROL_BYTES);
    expect(text).not.toContain("\u202E");
  });

  it.each(Object.entries(ompTestThemes))(
    "counts rows in renderResult on %s",
    async (_host, theme) => {
      const query = await tool("databases_query");
      const result = {
        content: [{ type: "text" as const, text: "ok" }],
        details: { rows: [[1], [2]], more: true },
      };

      expect(
        rendered(query.renderResult?.(result, { expanded: false, isPartial: false }, theme)),
      ).toBe(
        "success(status.done) accent(Query Database) accent([read]) dim(2 rows | more)\ntoolOutput(ok)",
      );
    },
  );
});
