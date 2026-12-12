import { z } from "zod";
import { error, member, mutation, workflow } from "../logic";
import * as stock from "../stock";
import { findOrder } from "./data";

export const empty = error();
export const expired = error({ id: "timeout" });

export const followUp = workflow({
  async handler(ctx) { throw ctx.error(expired); },
});

/** Its own error, one two runs deep, a private function's policy, and its built-ins */
export const place = mutation({
  input: z.object({ id: z.string() }),
  authorize: member,
  async handler(ctx, { id }) {
    await findOrder(ctx, id);
    if (!id) throw ctx.error(empty);
    await ctx.run(stock.reserve, { sku: id });
    await ctx.run(audit);
  },
});

// private and unnamed: its policy refuses as "orders.forbidden"
const audit = mutation({ authorize: member, handler: async () => {} });

/** No input and no policy: only a deny of its own */
export const refund = mutation({
  async handler(ctx) {
    const { error } = ctx;
    throw error.deny();
  },
});
