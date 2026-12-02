import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { databaseQueue, drizzleAdapter } from "logic-sdk/drizzle/pg";
import * as catalog from "../src/logic/catalog";
import { createRegistry, type Mailer } from "../src/logic/init";
import type { Scope } from "../src/logic/policies";
import * as orders from "../src/logic/orders";

/** The real Postgres engine, in process (PGlite): no Docker needed. Each test is a rolled-back transaction. */
const pg = new PGlite();
await pg.exec(readFileSync(new URL("../src/db/migrate.sql", import.meta.url), "utf8"));

export function memoryMailer() {
  const sent: Parameters<Mailer["send"]>[0][] = [];
  return { sent, send: async (mail: (typeof sent)[number]) => void sent.push(mail) };
}

export const shop = createRegistry({
  modules: { catalog, orders },
  database: { adapter: drizzleAdapter(drizzle({ client: pg })) },
  services: { mailer: memoryMailer() },
  config: { app: { url: "https://shop.test" }, orders: { maxItems: 10 } },
  jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
});

export const guest: Scope = { kind: "visitor" };
export const ana: Scope = { kind: "user", user: { id: "ana", role: "customer" } };
export const leo: Scope = { kind: "user", user: { id: "leo", role: "customer" } };
export const sam: Scope = { kind: "user", user: { id: "sam", role: "staff" } };
