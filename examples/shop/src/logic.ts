import { init, type MutationCtx as Mutation, type QueryCtx as Query } from "logic-sdk";
import type { DrizzleDb } from "logic-sdk/drizzle/pg";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

export type Db = PgAsyncDatabase<PgQueryResultHKT>;

/** Who is calling: your own type, the library only passes it along. A union, so policies can narrow it. */
export type User = { id: string; role: "customer" | "staff" };
export type Scope = { user: null } | SignedIn | System;
export type SignedIn = { user: User };
/**
 * Work nobody asked for in a request, like a cron: no user, and a name for what's acting. Policies say what it may do;
 * a request's scope is never one (see `scopeOf` in http.ts).
 */
export type System = { user: null; system: string };
export const asSystem = (name: string): System => ({ user: null, system: name });

/** Settings every function reads as `ctx.config`. Filled from env at the entry (see shop.ts). */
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
  db: DrizzleDb<Db>;
  services: { mailer: Mailer };
  config: Settings;
};

export const { query, mutation, action, event, listener, cron, error, createRegistry } = init<Config>();

// What helpers take: `findOrder(ctx, id)`
export type QueryCtx = Query<Config>;
export type MutationCtx = Mutation<Config>;
