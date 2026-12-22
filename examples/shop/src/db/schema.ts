import { integer, jsonb, text, timestamp, uuid, snakeCase } from "drizzle-orm/pg-core";

export const products = snakeCase.table("products", {
  sku: text().primaryKey(),
  name: text().notNull(),
  price: integer().notNull(), // cents
  stock: integer().notNull(),
});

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
