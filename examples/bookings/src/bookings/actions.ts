import { z } from "zod";
import { action } from "../logic";
import { anyone } from "../policies";
import { amountDue, confirmPaid } from "./data";
import { Booking } from "./schema";

/**
 * Charge the guest and confirm the booking. Refund the charge if confirmation fails.
 *
 * Use an action for the payment request. It holds no transaction during that request.
 * Checkout uses two private functions to read the amount and confirm payment. Both use the guest's scope.
 */
export const checkout = action({
  input: z.object({ bookingId: z.uuid() }),
  authorize: anyone,
  output: z.object({ booking: Booking, chargeId: z.string() }),
  async handler(ctx, input) {
    const { total } = await ctx.run(amountDue, { bookingId: input.bookingId });
    const { chargeId } = await ctx.services.payments.charge({ amount: total, reference: input.bookingId });
    try {
      return { booking: await ctx.run(confirmPaid, { bookingId: input.bookingId, chargeId }), chargeId };
    } catch (e) {
      await ctx.services.payments.refund(chargeId);
      throw e;
    }
  },
});
