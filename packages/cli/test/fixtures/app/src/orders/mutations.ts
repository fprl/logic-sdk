import { z } from "zod";
import { action, anyone, cron, mutation, query, staff, staffOrSystem } from "../init";
import { confirmOrder, confirmPaid } from "./data";
import { confirmed } from "./events";

// the row has an accountId; the declared output doesn't
const Order = z.object({ id: z.uuid(), status: z.enum(["placed", "confirmed"]) });

/** Confirm a placed order: holds its stock and tells the other modules */
export const confirm = mutation({
  input: z.object({ orderId: z.uuid() }),
  authorize: staff,
  output: Order,
  async handler(ctx, { orderId }) {
    const order = await confirmOrder(ctx, orderId);
    ctx.emit(confirmed, { orderId });
    return order;
  },
});

/** Charge the customer, then confirm the order */
export const checkout = action({
  input: z.object({ orderId: z.uuid() }),
  authorize: anyone,
  handler: (ctx, input) => ctx.run(confirmPaid, input),
});

/** How many orders wait to ship */
export const toShip = query({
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
  },
});
