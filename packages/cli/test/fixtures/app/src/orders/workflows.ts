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

// One mutation for each workflow edge the graph test checks: starts, resumes and cancels.
export const recordPayment = mutation({
  input: z.object({ orderId: z.uuid(), chargeId: z.string() }),
  async handler(ctx, { orderId, chargeId }) {
    await ctx.start(awaitPayment, { orderId }, { runId: orderId });
    await ctx.resume(awaitPayment, orderId, { wait: "paid", value: { chargeId } });
    await ctx.cancel(awaitPayment, orderId);
  },
});
