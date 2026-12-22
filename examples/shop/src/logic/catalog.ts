import { and, asc, eq, gte, sql } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { products } from "../db/schema";
import { error, fn } from "./init";
import { anyone } from "./policies";

/** What callers get back. */
const Product = createSelectSchema(products);

/** Not enough left. */
export const outOfStock = error({
  kind: "conflict",
  details: z.object({ sku: z.string() }),
  message: "$sku is out of stock",
});

/** No product with that SKU. */
export const unknownProduct = error({ details: z.object({ sku: z.string() }), message: "There's no $sku" });

/** Everything for sale, with prices and stock */
export const list = fn({
  authorize: anyone,
  output: z.array(Product),
  async handler(ctx) {
    return ctx.db.select().from(products).orderBy(asc(products.name));
  },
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
export const reserve = fn({
  input: Items,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const lines = [];
      for (const { sku, quantity } of inLockOrder(input.items)) {
        // The check and the write are one statement, so two buyers can't both take the last one
        const [product] = await tx
          .update(products)
          .set({ stock: sql`${products.stock} - ${quantity}` })
          .where(and(eq(products.sku, sku), gte(products.stock, quantity)))
          .returning();

        if (!product) {
          const [known] = await tx.select().from(products).where(eq(products.sku, sku));
          throw known ? ctx.error(outOfStock, { sku }) : ctx.error(unknownProduct, { sku });
        }

        lines.push({ sku, name: product.name, price: product.price, quantity });
      }

      return lines;
    });
  },
});

/**
 * Put items back in stock
 *
 * Internal: put items back, when an order is cancelled.
 */
export const release = fn({
  input: Items,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      for (const { sku, quantity } of inLockOrder(input.items)) {
        await tx
          .update(products)
          .set({ stock: sql`${products.stock} + ${quantity}` })
          .where(eq(products.sku, sku));
      }
    });
  },
});
