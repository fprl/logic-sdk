import { drizzle } from "drizzle-orm/postgres-js";
import { databaseQueue, drizzleAdapter } from "logic-sdk/drizzle/pg";
import { after } from "next/server";
import postgres from "postgres";

import { createRegistry } from "../logic/init";
import { modules } from "../logic/modules";

// Next.js: one pool for the server (dev hot reload opens a new pool per reload; fine for a demo).
export const shop = createRegistry({
  modules,
  database: {
    adapter: drizzleAdapter(
      drizzle({ client: postgres(process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5442/postgres") }),
    ),
  },
  services: { mailer: { send: async (mail) => console.log("[mail]", mail) } }, // swap for Resend, Postmark...
  config: {
    app: { url: process.env.APP_URL ?? "http://localhost:3200" },
    orders: { maxItems: Number(process.env.MAX_ITEMS) || 10 },
  },
  jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } }, // Demo auth. See shop/node.ts.
  // Delivery starts before `after()`. The hook keeps it alive after the response.
  waitUntil: (promise) => after(() => promise),
});

// Demo auth: you're always ana. Put your real session lookup here.
export const caller = () => shop.as({ kind: "user", user: { id: "ana", role: "customer" } });
