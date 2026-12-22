import { z } from "zod";
import { fn, type Ctx, type Db } from "../init";
import * as stock from "../stock";
import { confirmed } from "./events";

/** A helper: show orders.confirm lists stock.hold through it. */
export async function confirmOrder(ctx: Ctx, db: Db, id: string) {
  const order = db.rows.find((o) => o.id === id);
  if (!order) throw ctx.error.notFound();
  await ctx.run(stock.hold, { orderId: id }, { db });
  order.status = "confirmed";
  return order;
}

/**
 * Confirm an order the customer has just paid for
 *
 * Private: the index doesn't export it, so only checkout runs it.
 */
export const confirmPaid = fn({
  input: z.object({ orderId: z.uuid() }),
  handler: (ctx, { orderId }) => ctx.db.transaction(async (tx) => {
    const order = await confirmOrder(ctx, tx, orderId);
    await ctx.emit(confirmed, { orderId }, { db: tx });
    return order;
  }),
});
