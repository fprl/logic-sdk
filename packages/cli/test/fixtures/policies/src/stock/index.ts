import { z } from "zod";
import { fn } from "../init";

/** Release stock */
export const release = fn({
  input: z.object({ sku: z.string() }),
  handler: async (_, { sku }) => ({ sku }),
});
