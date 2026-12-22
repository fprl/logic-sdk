import { and, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { properties } from "../db/schema";
import { fn } from "./init";
import { anyone, owner } from "./policies";

const Property = createSelectSchema(properties).omit({ accountId: true });

/** Get a property by id */
export const get = fn({
  input: z.object({ propertyId: z.uuid() }),
  authorize: anyone,
  output: Property,
  async handler(ctx, { propertyId }) {
    const [p] = await ctx.db
      .select()
      .from(properties)
      .where(and(eq(properties.accountId, ctx.scope.accountId), eq(properties.id, propertyId)));

    if (!p) throw ctx.error.notFound(); // "properties.notFound"

    return p;
  },
});

/** Add a property to the account */
export const create = fn({
  input: z.object({
    name: z.string().min(1),
    nightlyRate: z.int().positive(),
    cleaningFee: z.int().min(0),
    minNights: z.int().min(1).default(1),
  }),
  authorize: owner,
  output: Property,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const [p] = await tx
        .insert(properties)
        .values({ ...input, accountId: ctx.scope.accountId })
        .returning();

      return p!;
    });
  },
});
