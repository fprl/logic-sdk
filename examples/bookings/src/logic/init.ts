import { init } from "logic-sdk";
import type { DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

import type { relations } from "../db/relations";
import type { Scope } from "./policies";
import type { Services } from "./services";

type Config = {
  scope: Scope;
  db: DrizzlePgDatabase<typeof relations>; // PGlite in tests, postgres.js in production
  services: Services;
};

export type Db = Config["db"];

export const { fn, event, listener, workflow, error, createRegistry } = init<Config>();
