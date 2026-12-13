import { z } from "zod";
import { mutation, workflow } from "../init";
import { confirm } from "./mutations";

/** Confirm an order when its payment arrives */
export const awaitPayment = workflow({
  input: z.object({ orderId: z.uuid() }),
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { orderId }) {
    await ctx.wait("paid");
    await ctx.run(confirm, { orderId });
  },
});

export const startPayment = mutation({
  input: z.object({ orderId: z.uuid() }),
  async handler(ctx, { orderId }) {
    await ctx.start(awaitPayment, { orderId }, { runId: orderId });
  },
});

export const recordPayment = mutation({
  input: z.object({ orderId: z.uuid(), chargeId: z.string() }),
  async handler(ctx, { orderId, chargeId }) {
    await ctx.resume(awaitPayment, orderId, { wait: "paid", value: { chargeId } });
  },
});

export const cancelPayment = mutation({
  input: z.object({ orderId: z.uuid() }),
  async handler(ctx, { orderId }) {
    await ctx.cancel(awaitPayment, orderId);
  },
});
