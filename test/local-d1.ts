import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database } from "@cloudflare/workers-types";
import { getPlatformProxy } from "wrangler";

export function localD1(directory: string) {
  const configPath = join(directory, "wrangler.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      name: "batch-test",
      compatibility_date: "2026-01-01",
      d1_databases: [{ binding: "DB", database_name: "tracks", database_id: "local" }],
    }),
  );
  return getPlatformProxy<{ DB: D1Database }>({ configPath, persist: false });
}
