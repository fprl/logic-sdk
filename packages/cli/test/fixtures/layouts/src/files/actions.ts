import { z } from "zod";
import { fn } from "../init";
import * as data from "./data";

/** Delete what's stored */
const purge = fn({
  input: z.object({ key: z.string() }),
  output: z.object({ at: z.date() }), // declared, but JSON Schema has no Date
  handler: async () => ({ at: new Date() }),
});

/** Store a file: the only way to record one */
export const upload = fn({
  handler: async (ctx) => {
    await ctx.run(data.record); // through a namespace import
    await ctx.run(tidy);
  },
});

/** Unexported in its file, with an id for traces */
const tidy = fn({ id: "tidy", handler: async () => 1 });

export { purge };
