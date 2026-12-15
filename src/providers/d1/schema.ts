import { DatabasesError } from "../../core/errors.ts";
import type { D1Client } from "./client.ts";
import { read } from "../../sqlite.ts";

interface SchemaEntry {
  readonly kind: "table" | "column" | "index" | "foreign key";
  readonly table: string;
  /** Foreign keys have no stable ID. Their name here is the JSON array of local columns. */
  readonly name: string;
}

export interface D1SchemaDifference extends SchemaEntry {
  readonly status: "missing" | "unexpected" | "changed";
  /** Stored SQL or JSON metadata, null on the side without this entry. */
  readonly reference: string | null;
  readonly live: string | null;
}

/** Read each catalog in one snapshot. Even an empty catalog must return the count row. */
const CATALOG = `WITH app AS (
  SELECT name, sql FROM sqlite_schema WHERE type = 'table'
    AND lower(name) NOT GLOB 'sqlite_*'
    AND lower(name) NOT GLOB '_cf_*'
    AND lower(name) <> 'd1_migrations'
), keys AS (
  SELECT a.name AS owner, f.id, json_group_array(f."from" ORDER BY f.seq) AS local,
    json_object('table', f."table", 'references', json_group_array(f."to" ORDER BY f.seq),
      'onUpdate', f.on_update, 'onDelete', f.on_delete) AS target
  FROM app a JOIN pragma_foreign_key_list(a.name) f GROUP BY a.name, f.id
), entries(kind, owner, name, definition) AS (
  SELECT 'table', name, name, sql FROM app
  UNION ALL
  SELECT 'column', a.name, c.name, json_object('position', c.cid, 'type', c.type,
    'notNull', c."notnull", 'default', c.dflt_value, 'primaryKey', c.pk, 'hidden', c.hidden)
  FROM app a JOIN pragma_table_xinfo(a.name) c
  UNION ALL
  SELECT 'index', a.name, i.name, coalesce(s.sql, json_object('origin', i.origin,
    'columns', json((SELECT json_group_array(json_array(x.name, x.coll, x.desc) ORDER BY x.seqno)
      FROM pragma_index_xinfo(i.name) x WHERE x.key))))
  FROM app a JOIN pragma_index_list(a.name) i LEFT JOIN sqlite_schema s ON s.name = i.name AND s.type = 'index'
  UNION ALL
  SELECT 'foreign key', owner, local, json_group_array(json(target) ORDER BY target)
  FROM keys GROUP BY owner, local
)
SELECT kind, owner, name, definition FROM entries
UNION ALL SELECT 'count', '', '', cast(count(*) AS TEXT) FROM entries`;

interface Entry extends SchemaEntry {
  readonly definition: string;
}

function isKind(value: unknown): value is Entry["kind"] {
  return value === "table" || value === "column" || value === "index" || value === "foreign key";
}

function catalog(rows: readonly (readonly unknown[])[], side: string): Map<string, Entry> {
  const invalid = () => new DatabasesError(`Incomplete ${side} schema`, { code: "query" });
  const entries = new Map<string, Entry>();
  let count: unknown;
  for (const [kind, table, name, definition] of rows) {
    if (kind === "count") {
      count = definition;
      continue;
    }
    if (
      !isKind(kind) ||
      typeof table !== "string" ||
      typeof name !== "string" ||
      typeof definition !== "string"
    ) {
      throw invalid();
    }
    entries.set(JSON.stringify([kind, table, name]), { kind, table, name, definition });
  }
  if (rows.length !== entries.size + 1 || count !== String(entries.size)) throw invalid();
  return entries;
}

/**
 * @param reference - SQLite file built from the expected migrations.
 * @param live - D1 client from the HTTP or binding adapter.
 * @returns {Promise<D1SchemaDifference[]>} Differences from the file, or an empty array for a match.
 */
export async function compareD1Schema(
  reference: string,
  live: Pick<D1Client, "all">,
): Promise<D1SchemaDifference[]> {
  const expected = catalog((await read(reference, { sql: CATALOG })).rows, "reference");
  const rows = await live.all<{ kind: string; owner: string; name: string; definition: string }>(
    CATALOG,
  );
  const actual = catalog(
    rows.map(({ kind, owner, name, definition }) => [kind, owner, name, definition]),
    "live",
  );
  const differences: D1SchemaDifference[] = [];
  for (const [key, { kind, table, name, definition }] of expected) {
    const found = actual.get(key);
    actual.delete(key);
    if (found?.definition === definition) continue;
    differences.push({
      kind,
      table,
      name,
      status: found ? "changed" : "missing",
      reference: definition,
      live: found?.definition ?? null,
    });
  }
  for (const { kind, table, name, definition } of actual.values()) {
    differences.push({
      kind,
      table,
      name,
      status: "unexpected",
      reference: null,
      live: definition,
    });
  }
  return differences;
}
