import { z } from "zod";
import * as availability from "../availability";
import { event, listener, mutation, workflow } from "../logic";
import { lockBooking, setStatus } from "./data";

const bookingInput = z.object({ bookingId: z.uuid() });

/** Remind an unpaid guest after 12 hours, then release the dates 12 hours after the reminder. */
export const awaitPayment = workflow({
  input: bookingInput,
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { bookingId }) {
    await ctx.sleep({ delay: 12 * 60 * 60 * 1000 });
    await ctx.run(remindToPay, { bookingId });
    const paid = await ctx.wait("paid", { timeout: 12 * 60 * 60 * 1000 });
    if (paid === null) await ctx.run(expire, { bookingId });
  },
});

export const paymentReminder = event({ payload: z.object({ guestEmail: z.email() }) });

export const emailPaymentReminder = listener({
  event: () => paymentReminder,
  async handler(ctx, { guestEmail }) {
    await ctx.services.mailer.send({ to: guestEmail, subject: "Payment reminder", locale: ctx.scope.locale });
  },
});

/** Request a payment reminder while the booking is pending. */
export const remindToPay = mutation({
  input: bookingInput,
  async handler(ctx, { bookingId }) {
    const booking = await lockBooking(ctx, bookingId);
    if (booking.status === "pending") ctx.emit(paymentReminder, { guestEmail: booking.guestEmail });
  },
});

/** Release the dates for an unpaid booking. */
export const expire = mutation({
  input: bookingInput,
  async handler(ctx, { bookingId }) {
    const booking = await lockBooking(ctx, bookingId);
    if (booking.status !== "pending") return;
    await ctx.run(availability.release, { sourceId: bookingId });
    await setStatus(ctx, bookingId, "expired");
  },
});
