import { fn } from "../init";
import { record } from "./data";

/** Confirm a booking */
export const confirm = fn({ handler: async () => 1 });

/** Take the payment */
export const pay = fn({
  handler: async (ctx) => {
    await ctx.run(record);
    await ctx.run(confirm);
  },
});
