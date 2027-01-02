---
name: databases-explain
description: Check whether a slow SELECT scans a table or uses an index in SQLite, Postgres or Cloudflare D1. Compare query plans with @agntn/databases without fetching matching rows.
compatibility: Use the databases tools or a local install of @agntn/databases on a supported Node.js version. The shell example uses SQLite.
---

# Will the engine use that index?

Call `databases_providers` for a connection name or use an absolute SQLite path. Pass it as `database` to `databases_schema_get` with the relevant `table`. Check which columns the index covers, in order.

Give `databases_explain` the same `database` and the original `SELECT` as `sql`. Leave off `EXPLAIN`. Bind values in `params` in placeholder order. Use `?` for SQLite and D1, `$1`, `$2` for Postgres.

## Compare two lookups

Which predicate can use the primary key? Create a demo in a fresh `shop-*` directory with `orders(id INTEGER PRIMARY KEY, status TEXT)`:

```sh
demo=$(node ./node_modules/@agntn/databases/skills/databases-query/scripts/shop.mjs)
db=./node_modules/.bin/databases
"$db" explain "$demo/shop.db" "SELECT id FROM orders WHERE status = 'open' ORDER BY id"
"$db" explain "$demo/shop.db" "SELECT id FROM orders WHERE id = 42"
```

In SQLite, `SEARCH` visits a subset. `SCAN` can walk a whole index too. Read the rest of the line before reporting a table scan. In Postgres, look for `Seq Scan` or an index access path.

A scan on four orders is hardly a crisis. Report the access path, not a runtime estimate. To compare rewrites, keep the result and bound values the same. Don't run the query or create an index just to get a plan.
