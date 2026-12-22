import { sql } from "drizzle-orm";
import { check, integer, jsonb, text, timestamp, uuid, snakeCase } from "drizzle-orm/pg-core";

export { jobsTable, cronRunsTable } from "logic-sdk/drizzle/pg";

export const products = snakeCase.table(
  "products",
  {
    sku: text().primaryKey(),
    name: text().notNull(),
    price: integer().notNull(), // cents
    stock: integer().notNull(),
  },
  (t) => [check("products_stock_nonnegative", sql`${t.stock} >= 0`)],
);

export const orders = snakeCase.table("orders", {
  id: uuid().primaryKey().defaultRandom(),
  customerId: text().notNull(),
  status: text({ enum: ["placed", "shipped", "cancelled"] })
    .notNull()
    .default("placed"),
  items: jsonb().$type<{ sku: string; name: string; price: number; quantity: number }[]>().notNull(), // name and price as they were when ordered
  total: integer().notNull(), // cents
  createdAt: timestamp({ withTimezone: true }).notNull(),
});
