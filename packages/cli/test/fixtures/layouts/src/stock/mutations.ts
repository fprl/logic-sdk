import { z } from "zod";
import { fn } from "../init";
import { log } from "../shared/audit";

/** Reserve stock */
export const hold = fn({
  input: z.object({ sku: z.string() }),
  handler: async (ctx, { sku }) => {
    await ctx.run(log);
    return { sku };
  },
});
