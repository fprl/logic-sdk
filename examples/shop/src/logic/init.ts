import { init, type MutationCtx as Mutation, type QueryCtx as Query } from "logic-sdk";
import type { DrizzleDb } from "logic-sdk/drizzle/pg";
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
  db: DrizzleDb; // any Postgres driver: PGlite in tests, postgres.js on the hosts
  services: { mailer: Mailer };
  config: Settings;
};

export const { query, mutation, action, event, listener, cron, error, createRegistry } = init<Config>();

// What helpers take: `findOrder(ctx, id)`
export type QueryCtx = Query<Config>;
export type MutationCtx = Mutation<Config>;
