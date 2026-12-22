import { init } from "logic-sdk";
import type { DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

import type { relations } from "../db/relations";
import type { Scope } from "./policies";

/** Settings every function reads as `ctx.config`. Each host fills them from its env. */
export type Settings = {
  app: { url: string };
  orders: { maxItems: number };
};

export interface Mailer {
  /** `idempotencyKey`: the same key again doesn't send again (Resend and others take one). */
  send(mail: { to: string; subject: string; text: string; idempotencyKey?: string }): Promise<void>;
}

type Config = {
  scope: Scope;
  db: DrizzlePgDatabase<typeof relations>; // PGlite in tests and postgres.js on the hosts
  services: { mailer: Mailer };
  config: Settings;
};

export const { fn, event, listener, cron, error, createRegistry } = init<Config>();

export type Db = Config["db"];
