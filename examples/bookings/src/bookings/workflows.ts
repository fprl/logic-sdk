import { z } from "zod";
import * as availability from "../availability";
import { event, listener, mutation, workflow } from "../logic";
import { lockBooking, setStatus } from "./data";

const bookingInput = z.object({ bookingId: z.uuid() });

/** Release held dates if the guest does not pay within 24 hours. */
export const awaitPayment = workflow({
  input: bookingInput,
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { bookingId }) {
    await ctx.sleep({ delay: 12 * 60 * 60 });
    await ctx.run(remindToPay, { bookingId });
    const paid = await ctx.wait("paid", { timeout: 12 * 60 * 60 });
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
