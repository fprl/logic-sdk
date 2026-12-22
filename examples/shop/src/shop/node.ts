import { databaseQueue, drizzleAdapter } from "logic-sdk/drizzle/pg";

import { db } from "../db/client";
import { createRegistry } from "../logic/init";
import { modules } from "../logic/modules";

// The registry on Node: one pool for the process. No side effects, so anything can import it (node.ts, a script).
export const shop = createRegistry({
  modules,
  database: { adapter: drizzleAdapter(db) },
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
