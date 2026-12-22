import { and, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { bookings } from "../../db/schema";
import { error, type Db } from "../init";
import type { Actor } from "../policies";

/** What callers get back: the row without internal columns. */
export const Booking = createSelectSchema(bookings).omit({ accountId: true, remindedAt: true });

export const bookingInput = z.object({ bookingId: z.uuid() });

/** Only a pending booking can be confirmed or paid. */
export const notPending = error({
  details: z.object({ status: z.string() }),
  message: "The booking is $status, not pending",
});

type Row = typeof bookings.$inferSelect;

type BookingKey = { accountId: string; bookingId: string };

/** Every read goes through the account. */
export function findBooking(db: Db, { accountId, bookingId }: BookingKey) {
  return db.query.bookings.findFirst({ where: { id: bookingId, accountId } });
}

/** Relational queries can't lock a row. */
export async function lockBooking(db: Db, { accountId, bookingId }: BookingKey) {
  const [b] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.accountId, accountId), eq(bookings.id, bookingId)))
    .for("update");

  return b;
}

export async function setStatus(db: Db, { accountId, bookingId, status }: BookingKey & { status: Row["status"] }) {
  const [b] = await db
    .update(bookings)
    .set({ status })
    .where(and(eq(bookings.accountId, accountId), eq(bookings.id, bookingId)))
    .returning();

  return b!;
}

/** Owners may cancel a pending booking. An agent or admin can also cancel a confirmed stay. */
export const canCancel = (actor: Actor, b: Row) =>
  actor.role === "agent" || actor.role === "admin" || (actor.role === "owner" && b.status === "pending");
