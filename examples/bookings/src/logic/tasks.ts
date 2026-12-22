import { eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { tasks } from "../db/schema";
import * as bookings from "./bookings";
import { fn, listener } from "./init";
import { agent } from "./policies";

const Task = createSelectSchema(tasks).omit({ accountId: true });

/** Open tasks for the account */
export const list = fn({
  input: z.object({}).optional(),
  authorize: agent,
  output: z.array(Task),
  async handler(ctx) {
    return ctx.db.select().from(tasks).where(eq(tasks.accountId, ctx.scope.accountId));
  },
});

/** Create an operations task */
export const create = fn({
  input: z.object({ title: z.string().min(1), bookingId: z.uuid().optional() }),
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const [t] = await tx
        .insert(tasks)
        .values({ ...input, accountId: ctx.scope.accountId })
        .returning();

      return t!;
    });
  },
});

/** Create the key-handover task and email the guest in their language */
export const prepareStay = listener({
  event: () => bookings.confirmed,
  async handler(ctx, payload) {
    const { bookingId, guestEmail } = payload;
    await ctx.run(create, { title: "Prepare keys", bookingId });
    await ctx.services.mailer.send({ to: guestEmail, subject: "Your booking is confirmed", locale: ctx.scope.locale });
  },
});
