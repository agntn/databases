---
name: databases-migration-status
description: Check which SQL migrations ran, changed or went missing with @agntn/databases. Compare local files with database history, including Wrangler and cf, without applying anything.
compatibility: Use the databases tools or a local install of @agntn/databases on a supported Node.js version. You need the migration directory and read access to the database.
---

# Did that migration run?

A file on disk proves somebody wrote SQL. Did the database record it? Use `databases_migrations_status` with `database` and `directory`. Get the connection name from `databases_providers` or use an absolute SQLite path. The directory must be visible to the tool host.

## Pick the right history

For migrations managed by this package, leave `cloudflare` unset. For Wrangler or cf on D1 or local SQLite, set `cloudflare: true`. Pass `table` if the project uses a custom history table. Cloudflare history has no checksums to prove a file stayed unchanged.

The first command creates a fresh `shop-*` directory with a database and one SQL file. Neither manager has run it. Compare the two reports:

```sh
demo=$(node ./node_modules/@agntn/databases/skills/databases-query/scripts/shop.mjs)
db=./node_modules/.bin/databases
"$db" migrations status "$demo/shop.db" -d "$demo/migrations"
"$db" migrations status "$demo/shop.db" -d "$demo/migrations" --cloudflare
```

## Read the differences

- All files pending? Check the database and history table first. A missing table gives the same answer.
- `missing` means the recorded name has no matching `.sql` file at the top of the selected directory. Check the directory and branch. For nested migrations, check the project with Wrangler or cf instead.
- A changed file no longer matches its recorded checksum. Find the original before planning another migration.

Report the history and stop. Even an applied migration doesn't prove an index still exists. Check it with `databases_schema_get` using `database` and `table`.
