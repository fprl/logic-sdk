import { z } from "zod";
import { fn, workflow } from "../init";
import * as stock from "../stock";
import { confirm } from "./mutations";

/** Confirm an order when its payment arrives */
export const awaitPayment = workflow({
  input: z.object({ orderId: z.uuid() }),
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { orderId }) {
    await ctx.wait("paid");
    await ctx.step(confirm, { orderId });
  },
});

export const startPayment = fn({
  input: z.object({ orderId: z.uuid() }),
  handler: (ctx, { orderId }) => ctx.db.transaction(async (tx) => {
    await ctx.run(stock.hold, { orderId }, { db: tx });
    await ctx.start(awaitPayment, { orderId }, { runId: orderId, db: tx });
  }),
});

export const recordPayment = fn({
  input: z.object({ orderId: z.uuid(), chargeId: z.string() }),
  async handler(ctx, { orderId, chargeId }) {
    await ctx.resume(awaitPayment, orderId, { wait: "paid", value: { chargeId } });
  },
});

export const cancelPayment = fn({
  input: z.object({ orderId: z.uuid() }),
  async handler(ctx, { orderId }) {
    await ctx.cancel(awaitPayment, orderId);
  },
});
