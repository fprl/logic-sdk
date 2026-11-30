import { z } from "zod";
import { mutation } from "../logic";
import { anyone, staff } from "../policies";
import * as availability from "../availability";
import * as pricing from "../pricing";
import { canCancel, confirmBooking, findBooking, setStatus } from "./data";
import { alreadyCancelled, datesUnavailable } from "./errors";
import { cancelled, confirmed } from "./events";
import { Booking, bookings } from "./schema";

/** Request a booking. Prices it and checks the dates are free; nothing is held yet. */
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
      .values({ ...input, enquiryId: input.enquiryId ?? null, accountId: ctx.scope.accountId, total: price.total })
      .returning();
    return b!;
  },
});

/** Confirm a pending booking: holds its dates and tells the other modules */
export const confirm = mutation({
  input: z.object({ bookingId: z.uuid() }),
  authorize: staff,
  output: Booking,
  async handler(ctx, input) {
    const b = await confirmBooking(ctx, input.bookingId);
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
    const b = await findBooking(ctx, input.bookingId);
    if (!canCancel(ctx.scope.actor, b)) throw ctx.error.deny(); // "bookings.cancel.forbidden"
    if (b.status === "cancelled") throw ctx.error(alreadyCancelled);
    await ctx.run(availability.release, { sourceId: b.id });
    const updated = await setStatus(ctx, b.id, "cancelled");
    ctx.emit(cancelled, { bookingId: b.id });
    return updated;
  },
});
