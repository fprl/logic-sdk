import { and, asc, eq, gte, sql } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { integer, snakeCase, text } from "drizzle-orm/pg-core";
import { z } from "zod";
import { error, mutation, query } from "./init";
import { anyone } from "./policies";

// Small enough for one file. When it grows, make it a folder like orders/.

const products = snakeCase.table("products", {
  sku: text().primaryKey(),
  name: text().notNull(),
  price: integer().notNull(), // cents
  stock: integer().notNull(),
});

const Product = createSelectSchema(products);

/** Not enough left. */
export const outOfStock = error({ kind: "conflict", details: z.object({ sku: z.string() }), message: "$sku is out of stock" });
/** No product with that SKU. */
export const unknownProduct = error({ details: z.object({ sku: z.string() }), message: "There's no $sku" });

/** Everything for sale, with prices and stock */
export const list = query({
  authorize: anyone,
  output: z.array(Product),
  handler: (ctx) => ctx.db.select().from(products).orderBy(asc(products.name)),
});

const Items = z.object({
  items: z.array(z.object({ sku: z.string(), quantity: z.int().min(1) })).min(1),
});

/** Rows are locked in SKU order: two carts with the same products in opposite orders would deadlock. */
// not localeCompare: Node, Workers and Next must agree on the order
const inLockOrder = <T extends { sku: string }>(items: T[]) => items.toSorted((a, b) => (a.sku < b.sku ? -1 : 1));

/**
 * Take items out of stock and price them
 *
 * Internal: orders runs it. Takes stock at catalog prices, or fails on the first item that's short. Lines come back in
 * SKU order, the order it locks them in.
 */
export const reserve = mutation({
  input: Items,
  async handler(ctx, input) {
    const lines = [];
    for (const { sku, quantity } of inLockOrder(input.items)) {
      // The check and the write are one statement, so two buyers can't both take the last one
      const [product] = await ctx.db
        .update(products)
        .set({ stock: sql`${products.stock} - ${quantity}` })
        .where(and(eq(products.sku, sku), gte(products.stock, quantity)))
        .returning();
      if (!product) {
        const [known] = await ctx.db.select().from(products).where(eq(products.sku, sku));
        throw known ? ctx.error(outOfStock, { sku }) : ctx.error(unknownProduct, { sku });
      }
      lines.push({ sku, name: product.name, price: product.price, quantity });
    }
    return lines;
  },
});

/**
 * Put items back in stock
 *
 * Internal: put items back, when an order is cancelled.
 */
export const release = mutation({
  input: Items,
  async handler(ctx, input) {
    for (const { sku, quantity } of inLockOrder(input.items))
      await ctx.db
        .update(products)
        .set({ stock: sql`${products.stock} + ${quantity}` })
        .where(eq(products.sku, sku));
  },
});
