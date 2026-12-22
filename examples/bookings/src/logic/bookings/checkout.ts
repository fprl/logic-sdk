import { z } from "zod";

import { fn } from "../init";
import { anyone } from "../policies";
import { confirmed } from "./bookings";
import { bookingInput, findBooking, lockBooking, notPending, setStatus, Booking } from "./store";
import { awaitPayment } from "./unpaid";

/**
 * Charge the guest and confirm the booking. Refund the charge if confirmation fails.
 *
 * The payment request holds no transaction.
 */
export const checkout = fn({
  input: bookingInput,
  authorize: anyone,
  output: z.object({ booking: Booking, chargeId: z.string() }),
  async handler(ctx, { bookingId }) {
    const key = { accountId: ctx.scope.accountId, bookingId };
    const booking = await findBooking(ctx.db, key);
    if (!booking) throw ctx.error.notFound();
    if (booking.status !== "pending") throw ctx.error(notPending, { status: booking.status });

    const { chargeId } = await ctx.services.payments.charge({ amount: booking.total, reference: bookingId });
    try {
      return await ctx.db.transaction(async (tx) => {
        const locked = await lockBooking(tx, key);
        if (!locked) throw ctx.error.notFound();
        if (locked.status !== "pending") throw ctx.error(notPending, { status: locked.status });

        const b = await setStatus(tx, { ...key, status: "confirmed" });
        await ctx.resume(awaitPayment, b.id, { wait: "paid", value: { chargeId } }, { db: tx });
        await ctx.emit(confirmed, { bookingId: b.id, enquiryId: b.enquiryId, guestEmail: b.guestEmail }, { db: tx });

        return { booking: b, chargeId };
      });
    } catch (e) {
      await ctx.services.payments.refund(chargeId);
      throw e;
    }
  },
});
