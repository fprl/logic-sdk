import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { bookings } from "../../db/schema";
import * as availability from "../availability";
import { fn, event, listener, workflow } from "../init";
import { bookingInput, lockBooking, setStatus } from "./store";

export const paymentReminder = event({ payload: z.object({ guestEmail: z.email() }) });

/** Request a payment reminder while the booking is pending. */
export const remindToPay = fn({
  input: bookingInput,
  async handler(ctx, { bookingId }) {
    return ctx.db.transaction(async (tx) => {
      const booking = await lockBooking(tx, { accountId: ctx.scope.accountId, bookingId });
      if (!booking) throw ctx.error.notFound();
      if (booking.status !== "pending" || booking.remindedAt) return;

      await tx
        .update(bookings)
        .set({ remindedAt: ctx.now() })
        .where(and(eq(bookings.accountId, ctx.scope.accountId), eq(bookings.id, bookingId)));

      await ctx.emit(paymentReminder, { guestEmail: booking.guestEmail }, { db: tx });
    });
  },
});

/** Release the dates for an unpaid booking. */
export const expire = fn({
  input: bookingInput,
  async handler(ctx, { bookingId }) {
    return ctx.db.transaction(async (tx) => {
      const key = { accountId: ctx.scope.accountId, bookingId };
      const booking = await lockBooking(tx, key);
      if (!booking) throw ctx.error.notFound();
      if (booking.status !== "pending") return;

      await ctx.run(availability.release, { sourceId: bookingId }, { db: tx });
      await setStatus(tx, { ...key, status: "expired" });
    });
  },
});

/** Remind an unpaid guest after 12 hours, then release the dates 12 hours after the reminder. */
export const awaitPayment = workflow({
  input: z.object({ bookingId: z.uuid() }),
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { bookingId }) {
    await ctx.sleep({ delay: 12 * 60 * 60 * 1000 });
    await ctx.step(remindToPay, { bookingId });
    const paid = await ctx.wait("paid", { timeout: 12 * 60 * 60 * 1000 });
    if (paid === null) await ctx.step(expire, { bookingId }, { attempts: 5 });
  },
});

export const emailPaymentReminder = listener({
  event: () => paymentReminder,
  async handler(ctx, { guestEmail }) {
    await ctx.services.mailer.send({ to: guestEmail, subject: "Payment reminder", locale: ctx.scope.locale });
  },
});
