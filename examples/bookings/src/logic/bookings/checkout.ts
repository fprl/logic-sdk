import { z } from "zod";

import { fn } from "../init";
import { anyone } from "../policies";
import { confirmed } from "./bookings";
import { bookingInput, findBooking, lockBooking, notPending, setStatus, Booking } from "./store";
import { awaitPayment } from "./unpaid";

/**
 * Get the amount due for a pending booking.
 *
 * Private: the index doesn't export this function. Checkout reads only the total because guests cannot read the booking.
 */
export const amountDue = fn({
  input: z.object({ bookingId: z.uuid() }),
  async handler(ctx, input) {
    const b = await findBooking(ctx.db, { accountId: ctx.scope.accountId, bookingId: input.bookingId });
    if (!b) throw ctx.error.notFound();
    if (b.status !== "pending") throw ctx.error(notPending, { status: b.status });

    return { total: b.total };
  },
});

/**
 * Confirm a paid booking and resume its payment run.
 *
 * Private: only checkout runs it, after the guest pays.
 */
export const confirmPaid = fn({
  input: z.object({ bookingId: z.uuid(), chargeId: z.string() }),
  output: Booking,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const key = { accountId: ctx.scope.accountId, bookingId: input.bookingId };
      const booking = await lockBooking(tx, key);
      if (!booking) throw ctx.error.notFound();
      if (booking.status !== "pending") throw ctx.error(notPending, { status: booking.status });

      const b = await setStatus(tx, { ...key, status: "confirmed" });
      await ctx.resume(awaitPayment, b.id, { wait: "paid", value: { chargeId: input.chargeId } }, { db: tx });
      await ctx.emit(confirmed, { bookingId: b.id, enquiryId: b.enquiryId, guestEmail: b.guestEmail }, { db: tx });

      return b;
    });
  },
});

/**
 * Charge the guest and confirm the booking. Refund the charge if confirmation fails.
 *
 * The payment request holds no transaction. Both private functions use the guest's scope.
 */
export const checkout = fn({
  input: bookingInput,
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
