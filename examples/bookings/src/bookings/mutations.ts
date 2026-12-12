import { z } from "zod";
import { mutation } from "../logic";
import { anyone, staff } from "../policies";
import * as availability from "../availability";
import * as pricing from "../pricing";
import { canCancel, confirmBooking, lockBooking, setStatus } from "./data";
import { alreadyCancelled, datesUnavailable } from "./errors";
import { cancelled, confirmed } from "./events";
import { Booking, bookings } from "./schema";
import { awaitPayment } from "./workflows";

/** Hold dates for a booking and start its payment period. */
export const request = mutation({
  input: z.object({
    propertyId: z.uuid(),
    checkIn: z.iso.date(),
    checkOut: z.iso.date(),
    guestEmail: z.email(),
    enquiryId: z.uuid().optional(),
  }),
  authorize: anyone,
  output: Booking,
  async handler(ctx, input) {
    const range = { propertyId: input.propertyId, from: input.checkIn, to: input.checkOut };
    const { available } = await ctx.run(availability.check, range);
    if (!available) throw ctx.error(datesUnavailable); // "bookings.datesUnavailable": our error, our module
    const price = await ctx.run(pricing.priceStay, range);

    const [b] = await ctx.db
      .insert(bookings)
      .values({ ...input, accountId: ctx.scope.accountId, total: price.total })
      .returning();
    const booking = b!;
    await ctx.run(availability.hold, { ...range, reason: "booking", sourceId: booking.id });
    await ctx.start(awaitPayment, { bookingId: booking.id }, { runId: booking.id });
    return booking;
  },
});

/** Confirm a pending booking and end its payment period. */
export const confirm = mutation({
  input: z.object({ bookingId: z.uuid() }),
  authorize: staff,
  output: Booking,
  async handler(ctx, input) {
    const b = await confirmBooking(ctx, input.bookingId);
    await ctx.cancel(awaitPayment, { runId: b.id });
    ctx.emit(confirmed, { bookingId: b.id, enquiryId: b.enquiryId, guestEmail: b.guestEmail });
    return b;
  },
});

/** Cancel a booking and free its dates */
export const cancel = mutation({
  input: z.object({ bookingId: z.uuid() }),
  authorize: staff,
  output: Booking,
  async handler(ctx, input) {
    const b = await lockBooking(ctx, input.bookingId);
    if (!canCancel(ctx.scope.actor, b)) throw ctx.error.deny(); // "bookings.cancel.forbidden"
    if (b.status === "cancelled") throw ctx.error(alreadyCancelled);
    await ctx.cancel(awaitPayment, { runId: b.id });
    await ctx.run(availability.release, { sourceId: b.id });
    const updated = await setStatus(ctx, b.id, "cancelled");
    ctx.emit(cancelled, { bookingId: b.id });
    return updated;
  },
});
