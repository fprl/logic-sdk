import { init } from "logic-sdk";
import type { DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

import type { Scope } from "./policies";
import type { Services } from "./services";

type Config = { scope: Scope; db: DrizzlePgDatabase; services: Services }; // any Postgres driver with interactive transactions: PGlite in tests, postgres.js in production

export type Db = Config["db"];

export const { fn, event, listener, workflow, error, createRegistry } = init<Config>();
