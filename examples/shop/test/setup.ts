import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { databaseQueue, drizzleAdapter } from "logic-sdk/drizzle/pg";

import { relations } from "../src/db/relations";
import { seed } from "../src/db/seed";
import { createRegistry, type Mailer } from "../src/logic/init";
import { modules } from "../src/logic/modules";
import type { Scope } from "../src/logic/policies";

/** The real Postgres engine, in process (PGlite): no Docker needed. Each test is a rolled-back transaction. */
const db = drizzle({ client: new PGlite(), relations });
await migrate(db, { migrationsFolder: "src/db/migrations" });
await seed(db);

export function memoryMailer() {
  const sent: Parameters<Mailer["send"]>[0][] = [];

  return { sent, send: async (mail: (typeof sent)[number]) => void sent.push(mail) };
}

export const shop = createRegistry({
  modules,
  database: { adapter: drizzleAdapter(db) },
  services: { mailer: memoryMailer() },
  config: { app: { url: "https://shop.test" }, orders: { maxItems: 10 } },
  jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
});

export const guest: Scope = { kind: "visitor" };

export const ana: Scope = { kind: "user", user: { id: "ana", role: "customer" } };

export const leo: Scope = { kind: "user", user: { id: "leo", role: "customer" } };

export const sam: Scope = { kind: "user", user: { id: "sam", role: "staff" } };
