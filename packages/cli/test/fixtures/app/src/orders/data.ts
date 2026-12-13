import { z } from "zod";
import { mutation, type Ctx } from "../init";
import * as stock from "../stock";
import { confirmed } from "./events";

/** A helper: show orders.confirm lists stock.hold through it. */
export async function confirmOrder(ctx: Ctx, id: string) {
  const order = ctx.db.rows.find((o) => o.id === id);
  if (!order) throw ctx.error.notFound();
  await ctx.run(stock.hold, { orderId: id });
  order.status = "confirmed";
  return order;
}

/**
 * Confirm an order the customer has just paid for
 *
 * Private: the index doesn't export it, so only checkout runs it.
 */
export const confirmPaid = mutation({
  input: z.object({ orderId: z.uuid() }),
  async handler(ctx, { orderId }) {
    const order = await confirmOrder(ctx, orderId);
    ctx.emit(confirmed, { orderId });
    return order;
  },
});
