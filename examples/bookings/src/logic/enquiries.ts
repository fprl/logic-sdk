import { and, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { enquiries } from "../db/schema";
import * as bookings from "./bookings";
import { fn, listener } from "./init";
import { agent, anyone } from "./policies";

const Enquiry = createSelectSchema(enquiries).omit({ accountId: true });

/** Enquiries for the account, newest first */
export const list = fn({
  input: z.object({}).optional(),
  authorize: agent,
  output: z.array(Enquiry),
  async handler(ctx) {
    return ctx.db.query.enquiries.findMany({
      where: { accountId: ctx.scope.accountId },
      orderBy: { createdAt: "desc" },
    });
  },
});

/** A guest asks about a property */
export const create = fn({
  input: z.object({ propertyId: z.uuid(), guestEmail: z.email(), message: z.string().min(1) }),
  authorize: anyone,
  output: Enquiry,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const [e] = await tx
        .insert(enquiries)
        .values({ ...input, accountId: ctx.scope.accountId })
        .returning();

      return e!;
    });
  },
});

/** An enquiry turned into a confirmed booking */
export const markWon = fn({
  input: z.object({ enquiryId: z.uuid() }),
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      await tx
        .update(enquiries)
        .set({ status: "won" })
        .where(and(eq(enquiries.id, input.enquiryId), eq(enquiries.accountId, ctx.scope.accountId)));
    });
  },
});

/**
 * Mark the enquiry won when its booking is confirmed
 *
 * Enquiries owns this rule. Bookings doesn't know enquiries exist.
 */
export const winOnBooking = listener({
  event: () => bookings.confirmed,
  async handler(ctx, payload) {
    if (payload.enquiryId) await ctx.run(markWon, { enquiryId: payload.enquiryId });
  },
});
