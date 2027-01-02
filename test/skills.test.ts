import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DefaultPackageManager,
  SettingsManager,
  loadSkillsFromDir,
} from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";

const root = join(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "databases-skills-"));
const pkg = join(dir, "package");
const examples = {
  "databases-explain": ["SCAN orders", "SEARCH orders USING INTEGER PRIMARY KEY"],
  "databases-migration-status": ["0001_status.sql  pending", "Checksums unavailable"],
  "databases-query": ["orders (table)", "SCAN orders", "3 rows, more not read"],
  "databases-schema": ["orders  table", "primary key 1"],
  "databases-sqlite-read": ["9007199254740993 2000", "More receipts after 9007199254741002"],
};
const names = Object.keys(examples).sort();
const path = (name: string) => join(pkg, "skills", name, "SKILL.md");

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeAll(() => {
  const archive = execFileSync("npm", ["pack", root, "--offline", "--ignore-scripts", "--silent"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  execFileSync("tar", ["-xzf", archive], { cwd: dir });
  mkdirSync(join(dir, "node_modules/@agntn"), { recursive: true });
  mkdirSync(join(dir, "node_modules/.bin"));
  symlinkSync(pkg, join(dir, "node_modules/@agntn/databases"), "dir");
  symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"), "dir");
  symlinkSync(join(pkg, "dist/cli.mjs"), join(dir, "node_modules/.bin/databases"));
}, 30_000);

it("exposes the packed instructions to Pi", async () => {
  const { pi } = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as {
    pi: { skills: string[] };
  };
  expect(pi.skills).toEqual(["./skills"]);
  const manager = new DefaultPackageManager({
    cwd: dir,
    agentDir: join(dir, "agent"),
    settingsManager: SettingsManager.inMemory(),
  });
  const resources = await manager.resolveExtensionSources([pkg]);
  const enabled = resources.skills.filter((s) => s.enabled).map((s) => s.path);
  expect(enabled.sort()).toEqual(names.map(path));
  const result = loadSkillsFromDir({ dir: join(pkg, "skills"), source: "package" });
  expect(result.diagnostics).toEqual([]);
  expect(result.skills.map((s) => s.name).sort()).toEqual(names);
  for (const skill of result.skills) {
    expect(skill.filePath).toBe(path(skill.name));
    expect(skill.description).toBeTruthy();
    expect(readFileSync(skill.filePath, "utf8")).toBe(
      readFileSync(join(root, "skills", skill.name, "SKILL.md"), "utf8"),
    );
  }
});

const bun = spawnSync("bun", ["--version"]);
it.skipIf(bun.error && "code" in bun.error && bun.error.code === "ENOENT")(
  "discovers the packed skills through the OMP plugin provider",
  () => {
    const output = execFileSync("bun", [join(root, "test/fixtures/omp-skills.ts"), pkg], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(JSON.parse(output)).toEqual(names.map(path));
  },
);

it.skipIf(!existsSync(join(root, "dist"))).each(Object.entries(examples))(
  "runs the packed %s example without a host",
  (name, expected) => {
    const text = readFileSync(path(name), "utf8");
    const script = /```sh\n([\s\S]+?)\n```/u.exec(text)?.[1];
    expect.assert(script);
    const output = execFileSync("sh", ["-eu"], { cwd: dir, input: script, encoding: "utf8" });
    for (const line of expected) expect(output).toContain(line);
  },
);
