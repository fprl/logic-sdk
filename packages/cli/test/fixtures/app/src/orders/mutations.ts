import { z } from "zod";
import { fn, anyone, cron, staff, staffOrSystem } from "../init";
import { confirmOrder, confirmPaid } from "./data";
import { awaitPayment } from "./workflows";
import { confirmed, reported } from "./events";

// The row has an accountId. The output schema omits it.
const Order = z.object({ id: z.uuid(), status: z.enum(["placed", "confirmed"]) });

/** Confirm a placed order: holds its stock and tells the other modules */
export const confirm = fn({
  input: z.object({ orderId: z.uuid() }),
  authorize: staff,
  output: Order,
  handler: (ctx, { orderId }) => ctx.db.transaction(async (tx) => {
    const order = await confirmOrder(ctx, tx, orderId);
    await ctx.emit(confirmed, { orderId }, { db: tx });
    return order;
  }),
});

/** Charge the customer, then confirm the order */
export const checkout = fn({
  input: z.object({ orderId: z.uuid() }),
  authorize: anyone,
  handler: (ctx, input) => ctx.run(confirmPaid, input),
});

/** How many orders wait to ship */
export const toShip = fn({
  authorize: staffOrSystem,
  output: z.number(),
  handler: async ({ db }) => db.rows.filter((o) => o.status === "confirmed").length,
});

/** Weekday mornings, Madrid time: count the orders to ship */
export const sendDigest = cron({
  schedule: "0 8 * * 1-5",
  timezone: "Europe/Madrid",
  scope: { kind: "system", job: "orders.sendDigest" },
  async handler(ctx) {
    await ctx.run(toShip);
    await ctx.emit(reported, "digest");
    await ctx.schedule(toShip, undefined, { delay: 0 });
    await ctx.cancel(awaitPayment, "old");
  },
});
