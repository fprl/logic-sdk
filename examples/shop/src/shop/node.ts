import { drizzle } from "drizzle-orm/postgres-js";
import { databaseQueue, drizzleAdapter } from "logic-sdk/drizzle/pg";
import postgres from "postgres";
import * as catalog from "../logic/catalog";
import { createRegistry } from "../logic/init";
import * as orders from "../logic/orders";

// The registry on Node: one pool for the process. No side effects, so anything can import it (node.ts, a script).
export const shop = createRegistry({
  modules: { catalog, orders },
  database: { adapter: drizzleAdapter(drizzle({ client: postgres(process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5442/postgres") })) },
  services: { mailer: { send: async (mail) => console.log("[mail]", mail) } }, // swap for Resend, Postmark...
  config: {
    app: { url: process.env.APP_URL ?? "http://localhost:3000" },
    orders: { maxItems: Number(process.env.MAX_ITEMS) || 10 },
  },
  jobs: {
    adapter: databaseQueue(), // the database is the queue
    // demo auth has no users table. In your app: `store` the ids, `load` the user with today's role
    scope: { load: (_ctx, saved) => saved },
  },
});
