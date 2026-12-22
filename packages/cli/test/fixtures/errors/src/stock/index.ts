import { z } from "zod";
import { error, member, fn } from "../logic";

export const outOfStock = error();

/** Raises its own error and runs recount, which runs it back: a cycle */
export const reserve = fn({
  input: z.object({ sku: z.string() }),
  async handler(ctx, { sku }) {
    if (!sku) throw ctx.error(outOfStock);
    await ctx.run(recount, { sku });
  },
});

/** A policy and a notFound of its own */
export const recount = fn({
  input: z.object({ sku: z.string() }),
  authorize: member,
  async handler(ctx, { sku }) {
    if (sku === "gone") throw ctx.error.notFound();
    await ctx.run(reserve, { sku });
  },
});
