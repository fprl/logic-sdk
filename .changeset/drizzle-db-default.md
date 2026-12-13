---
"logic-sdk": patch
---

`DrizzleDb` supports Postgres drivers with interactive transactions, including postgres.js, node-postgres and PGlite. For relational queries, use `DrizzleDb<DrizzlePgDatabase<typeof relations>>`.
