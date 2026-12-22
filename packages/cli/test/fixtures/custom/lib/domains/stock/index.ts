import { z } from "zod";
import { fn } from "../../init";

/** Reserve stock */
export const reserve = fn({
  input: z.object({ sku: z.string() }),
  handler: async (_, { sku }) => ({ sku }),
});
