import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { mutation, query, type MutationCtx, type QueryCtx } from "../logic";
import type { Actor } from "../scope";
import { notPending } from "./errors";
import { confirmed } from "./events";
import { Booking, bookings } from "./schema";
import { awaitPayment } from "./workflows";

type Row = typeof bookings.$inferSelect;

/** Every read goes through the account. A booking in another account returns a not-found error. */
function bookingQuery(ctx: QueryCtx, id: string) {
  return ctx.db.select().from(bookings).where(and(eq(bookings.accountId, ctx.scope.accountId), eq(bookings.id, id)));
}

export async function findBooking(ctx: QueryCtx, id: string) {
  const [b] = await bookingQuery(ctx, id);
  if (!b) throw ctx.error.notFound();
  return b;
}

export async function lockBooking(ctx: MutationCtx, id: string) {
  const [b] = await bookingQuery(ctx, id).for("update");
  if (!b) throw ctx.error.notFound();
  return b;
}

export async function setStatus({ db, scope }: MutationCtx, id: string, status: Row["status"]) {
  const [b] = await db
    .update(bookings)
    .set({ status })
    .where(and(eq(bookings.accountId, scope.accountId), eq(bookings.id, id)))
    .returning();
  return b!;
}

/** Lock a pending booking and mark it confirmed. It already holds its dates. Each caller emits after confirmation. */
export async function confirmBooking(ctx: MutationCtx, id: string) {
  const b = await lockBooking(ctx, id);
  if (b.status !== "pending") throw ctx.error(notPending, { status: b.status });
  return setStatus(ctx, id, "confirmed");
}

/** Owners may cancel a pending booking. An agent or admin can also cancel a confirmed stay. */
export const canCancel = (actor: Actor, b: Row) =>
  actor.role === "agent" || actor.role === "admin" || (actor.role === "owner" && b.status === "pending");

/**
 * Get the amount due for a pending booking.
 *
 * The module index keeps this query private. Checkout reads only the total because guests cannot read the booking.
 */
export const amountDue = query({
  input: z.object({ bookingId: z.uuid() }),
  async handler(ctx, input) {
    const b = await findBooking(ctx, input.bookingId);
    if (b.status !== "pending") throw ctx.error(notPending, { status: b.status });
    return { total: b.total };
  },
});

/**
 * Confirm a paid booking and resume its payment run.
 *
 * The module index keeps this mutation private. Only checkout runs it after the guest pays.
 */
export const confirmPaid = mutation({
  input: z.object({ bookingId: z.uuid(), chargeId: z.string() }),
  output: Booking,
  async handler(ctx, input) {
    const b = await confirmBooking(ctx, input.bookingId);
    await ctx.resume(awaitPayment, { chargeId: input.chargeId }, { runId: b.id, wait: "paid" });
    ctx.emit(confirmed, { bookingId: b.id, enquiryId: b.enquiryId, guestEmail: b.guestEmail });
    return b;
  },
});
