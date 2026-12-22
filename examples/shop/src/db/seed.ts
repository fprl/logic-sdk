import type { DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

import { db } from "./client.ts";
import { products } from "./schema.ts";

export async function seed(db: DrizzlePgDatabase) {
  await db
    .insert(products)
    .values([
      { sku: "mug", name: "Logic mug", price: 1200, stock: 10 },
      { sku: "tee", name: "Logic tee", price: 2500, stock: 5 },
      { sku: "poster", name: "Signed poster", price: 4000, stock: 1 },
    ])
    .onConflictDoNothing();
}

if (import.meta.main) {
  await seed(db);
  await db.$client.end();
}
