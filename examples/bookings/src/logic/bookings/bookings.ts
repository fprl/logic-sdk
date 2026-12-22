import { z } from "zod";

import { bookings } from "../../db/schema";
import * as availability from "../availability";
import { fn, event, error } from "../init";
import { anyone, staff } from "../policies";
import * as pricing from "../pricing";
import { bookingInput, canCancel, findBooking, lockBooking, notPending, setStatus, Booking } from "./store";
import { awaitPayment } from "./unpaid";

/** It was cancelled already. */
export const alreadyCancelled = error({ message: "The booking is already cancelled" });

/** Another booking holds those dates. */
export const datesUnavailable = error({ kind: "conflict", message: "Those dates are taken" });

/** A booking was confirmed and its dates are held */
export const confirmed = event({
  payload: z.object({ bookingId: z.uuid(), enquiryId: z.uuid().nullable(), guestEmail: z.email() }),
});

export const cancelled = event({
  payload: z.object({ bookingId: z.uuid() }),
});

/** Get a booking */
export const get = fn({
  input: bookingInput,
  authorize: staff,
  output: Booking,
  async handler(ctx, { bookingId }) {
    const b = await findBooking(ctx.db, { accountId: ctx.scope.accountId, bookingId });
    if (!b) throw ctx.error.notFound();

    return b;
  },
});

/** Hold dates for a booking and start its payment period. */
export const request = fn({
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
    return ctx.db.transaction(async (tx) => {
      const range = { propertyId: input.propertyId, from: input.checkIn, to: input.checkOut };
      const { available } = await ctx.run(availability.check, range, { db: tx });
      if (!available) throw ctx.error(datesUnavailable); // "bookings.datesUnavailable": our error, our module

      const price = await ctx.run(pricing.priceStay, range, { db: tx });

      const [b] = await tx
        .insert(bookings)
        .values({ ...input, accountId: ctx.scope.accountId, total: price.total })
        .returning();

      const booking = b!;
      await ctx.run(availability.hold, { ...range, reason: "booking", sourceId: booking.id }, { db: tx });
      await ctx.start(awaitPayment, { bookingId: booking.id }, { runId: booking.id, db: tx });

      return booking;
    });
  },
});

/** Confirm a pending booking and end its payment period. */
export const confirm = fn({
  input: bookingInput,
  authorize: staff,
  output: Booking,
  async handler(ctx, { bookingId }) {
    return ctx.db.transaction(async (tx) => {
      const key = { accountId: ctx.scope.accountId, bookingId };
      const booking = await lockBooking(tx, key);
      if (!booking) throw ctx.error.notFound();
      if (booking.status !== "pending") throw ctx.error(notPending, { status: booking.status });

      const b = await setStatus(tx, { ...key, status: "confirmed" });
      await ctx.cancel(awaitPayment, b.id, { db: tx });
      await ctx.emit(confirmed, { bookingId: b.id, enquiryId: b.enquiryId, guestEmail: b.guestEmail }, { db: tx });

      return b;
    });
  },
});

/** Cancel a booking and free its dates */
export const cancel = fn({
  input: bookingInput,
  authorize: staff,
  output: Booking,
  async handler(ctx, { bookingId }) {
    return ctx.db.transaction(async (tx) => {
      const key = { accountId: ctx.scope.accountId, bookingId };
      const b = await lockBooking(tx, key);
      if (!b) throw ctx.error.notFound();
      if (!canCancel(ctx.scope.actor, b)) throw ctx.error.deny(); // "bookings.cancel.forbidden"
      if (b.status === "cancelled") throw ctx.error(alreadyCancelled);

      await ctx.cancel(awaitPayment, b.id, { db: tx });
      await ctx.run(availability.release, { sourceId: b.id }, { db: tx });
      const updated = await setStatus(tx, { ...key, status: "cancelled" });
      await ctx.emit(cancelled, { bookingId: b.id }, { db: tx });

      return updated;
    });
  },
});
