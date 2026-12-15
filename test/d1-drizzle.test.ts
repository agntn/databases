import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createD1 } from "@agntn/databases/d1/binding";
import { relations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { expect, expectTypeOf, it } from "vite-plus/test";
import { localD1 } from "./local-d1.ts";

const albums = sqliteTable("albums", { id: integer().primaryKey(), title: text().notNull() });
const tracks = sqliteTable("tracks", {
  id: integer().primaryKey(),
  album: integer().notNull(),
  title: text(),
});
const trackRelations = relations(tracks, ({ one }) => ({
  albumInfo: one(albums, { fields: [tracks.album], references: [albums.id] }),
}));
const schema = { albums, tracks, trackRelations };

it("shares a D1 binding without spelling out Drizzle's row types twice", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "d1-drizzle-"));
  const proxy = await localD1(dir.path);
  try {
    const { env } = proxy;
    const sql = createD1(env.DB);
    const db = drizzle(env.DB, { schema });
    await sql.run("CREATE TABLE albums (id INTEGER PRIMARY KEY, title TEXT NOT NULL)");
    await sql.run(
      "CREATE TABLE tracks (id INTEGER PRIMARY KEY, album INTEGER NOT NULL, title TEXT)",
    );
    await sql.run("INSERT INTO albums VALUES (?, ?)", [1, "Live"]);

    const [inserted, titles] = await db.batch([
      db.insert(tracks).values({ album: 1 }).returning({ id: tracks.id }),
      db.select({ title: tracks.title }).from(tracks),
    ]);
    expectTypeOf(inserted).toEqualTypeOf<{ id: number }[]>();
    expectTypeOf(titles).toEqualTypeOf<{ title: string | null }[]>();
    expect(inserted).toEqual([{ id: 1 }]);
    expect(titles).toEqual([{ title: null }]);

    const track = await sql.first<typeof tracks.$inferSelect>("SELECT * FROM tracks");
    expect(track).toEqual({ id: 1, album: 1, title: null });
    const rows = await db.query.tracks.findMany({
      columns: { title: true },
      with: { albumInfo: { columns: { title: true } } },
    });
    expectTypeOf(rows).toEqualTypeOf<{ title: string | null; albumInfo: { title: string } }[]>();
    expect(rows).toEqual([{ title: null, albumInfo: { title: "Live" } }]);
  } finally {
    await proxy.dispose();
  }
});
