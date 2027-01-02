---
name: databases-schema
description: Find a database connection, list tables and views or check column types, indexes and foreign keys before a join with @agntn/databases. No row samples needed.
compatibility: Use the databases tools or a local install of @agntn/databases on a supported Node.js version. The shell example needs a readable SQLite file.
---

# Find the keys for a join

Which database did the user mean? Call `databases_providers` without arguments. It lists configured names without connecting. Pick the requested name for `database`. For a local file, use its absolute path on the tool host.

1. Call `databases_schema_get` with just `database`. Check whether the candidate is a table or a view. If the list cuts off, look up the exact name directly.
2. Repeat with `table` set to that name. For Postgres, qualify it with the schema if the name is ambiguous.
3. Follow each foreign key to the referenced table. Describe that table too. For a composite key, match all columns in order.

Two columns called `id` are a lousy reason to join two tables. If there's no declared relationship, ask which columns belong together. You don't need anyone's order history to answer a schema question.

## Without an extension

From the project root, create a demo in a fresh `shop-*` directory. Inspect `orders` without reading a single order:

```sh
demo=$(node ./node_modules/@agntn/databases/skills/databases-query/scripts/shop.mjs)
./node_modules/.bin/databases schema "$demo/shop.db"
./node_modules/.bin/databases schema "$demo/shop.db" orders
```

Check the column types and key positions. An index alone doesn't establish a foreign key.
