---
name: databases-sqlite-read
description: Read uncut SQLite text, binary blobs or large integer IDs in a Node.js program with @agntn/databases/sqlite when a sample or query preview loses information.
compatibility: Requires a readable SQLite file and @agntn/databases installed locally. Use Node.js per engines.node in the package manifest. No extension needed.
---

# Keep the whole SQLite value

Did a cell get cut short? Raising the row limit won't bring back the rest of a blob. Use `read` from `@agntn/databases/sqlite` in your program. The query tool limits both rows and cell previews.

## Read one batch

Run from the project root. The first command creates a fresh `shop-*` directory with eleven receipts. Each has a large integer key and a 2000-byte blob.

```sh
demo=$(node ./node_modules/@agntn/databases/skills/databases-query/scripts/shop.mjs)
node --input-type=module - "$demo/shop.db" <<'JS'
import { read } from '@agntn/databases/sqlite'

const { rows, more } = await read(process.argv[2], {
  sql: 'SELECT id, body FROM receipts WHERE id > CAST(? AS INTEGER) ORDER BY id',
  params: ['0'],
  limit: 10,
  timeoutMs: 5000,
})
for (const [id, body] of rows) console.log(String(id), body.byteLength)
if (more) console.log('More receipts after', String(rows.at(-1)[0]))
JS
```

Need another batch? This example starts with positive IDs. Bind `String(rows.at(-1)[0])` in place of `'0'` when `more` is true. Large IDs can arrive as `bigint`, which `params` doesn't accept. The cast keeps the digits that `Number` would lose.

Without a limit, the result must fit in memory. A single cell can still be huge. The example prints byte counts, not receipt contents. A `refused` error means the statement didn't pass the read guard.
