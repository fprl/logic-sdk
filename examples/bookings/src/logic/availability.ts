import { and, eq, gt, lt, sql } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { holds } from "../db/schema";
import { fn, error, type Db } from "./init";
import { anyone, owner } from "./policies";
import * as properties from "./properties";

const Hold = createSelectSchema(holds);

/** Another hold overlaps those dates. */
export const datesUnavailable = error({
  kind: "conflict",
  details: z.object({ from: z.string(), to: z.string() }),
  message: "$from to $to is taken",
});

type NewHold = typeof holds.$inferInsert;

async function overlapping(db: Db, { propertyId, from, to }: Pick<NewHold, "propertyId" | "from" | "to">) {
  return db
    .select()
    .from(holds)
    .where(and(eq(holds.propertyId, propertyId), lt(holds.from, to), gt(holds.to, from)));
}

/** The one way dates get held: `hold` (other modules) and `block` (owners) both go through here. */
async function insertHold(db: Db, input: NewHold) {
  // One hold at a time per property: a concurrent confirm waits here, then sees the committed hold below.
  // Without it, two overlapping inserts deadlock inside the exclusion constraint instead of failing cleanly.
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${input.propertyId}))`);
  if ((await overlapping(db, input)).length) return undefined;

  const [h] = await db.insert(holds).values(input).returning(); // the exclusion constraint stays the final guarantee

  return h!;
}

export const Range = z
  .object({ propertyId: z.uuid(), from: z.iso.date(), to: z.iso.date() })
  .refine((r) => r.from < r.to, { error: "from must be before to", path: ["to"] });

/** Is a property free for a date range? Check-out day is free for the next check-in. */
export const check = fn({
  input: Range,
  authorize: anyone,
  output: z.object({ available: z.boolean() }),
  async handler(ctx, input) {
    const clashes = await overlapping(ctx.db, input);

    return { available: clashes.length === 0 };
  },
});

const HoldInput = Range.and(
  z.object({
    reason: z.enum(["booking", "owner_block", "maintenance", "channel_sync"]),
    sourceId: z.string(),
  }),
);

/**
 * Reserve a date range on a property's calendar
 *
 * Internal (not in src/rpc.ts): other modules call it with ctx.run.
 */
export const hold = fn({
  input: HoldInput,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const h = await insertHold(tx, input);
      if (!h) throw ctx.error(datesUnavailable, { from: input.from, to: input.to });

      return h;
    });
  },
});

/** Free every date held by a source (e.g. a cancelled booking) */
export const release = fn({
  input: z.object({ sourceId: z.string() }),
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const freed = await tx.delete(holds).where(eq(holds.sourceId, input.sourceId)).returning();

      return { released: freed.length };
    });
  },
});

/**
 * Block dates as the owner (personal use, maintenance)
 *
 * Exposed: owners block their own calendar. Same rules as `hold`, through the same helper.
 */
export const block = fn({
  input: Range.and(z.object({ reason: z.enum(["owner_block", "maintenance"]) })),
  authorize: owner,
  output: Hold,
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      await ctx.run(properties.get, { propertyId: input.propertyId }, { db: tx }); // another account's property is notFound
      const h = await insertHold(tx, { ...input, sourceId: `${input.reason}:${ctx.scope.actor.id}` });
      if (!h) throw ctx.error(datesUnavailable, { from: input.from, to: input.to });

      return h;
    });
  },
});
