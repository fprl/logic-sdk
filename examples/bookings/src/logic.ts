import { init, type MutationCtx as Mutation, type QueryCtx as Query } from "logic-sdk";
import type { DrizzleDb } from "logic-sdk/drizzle/pg";
import type { Scope } from "./scope";
import type { Services } from "./services";

type Config = { scope: Scope; db: DrizzleDb; services: Services }; // any Postgres driver with interactive transactions: PGlite in tests, postgres.js in production

/** What helpers take: `findBooking(ctx, id)`. A mutation's ctx works where a QueryCtx is expected. */
export type QueryCtx = Query<Config>;
export type MutationCtx = Mutation<Config>;

export const { query, mutation, action, event, listener, workflow, error, createRegistry } = init<Config>();
