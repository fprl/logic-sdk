---
"logic-sdk": patch
---

`DrizzleDb` with no argument takes any Postgres driver, so tests can use PGlite and production postgres.js without a cast. `DrizzlePgDatabase` names that type for helpers.
