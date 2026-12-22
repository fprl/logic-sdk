import { z } from "zod";
import { fn } from "./init";

/**
 * Hold stock for an order
 *
 * Internal: other modules run it, so it has no policy.
 */
export const hold = fn({
  input: z.object({ orderId: z.string() }),
  handler: async (_, { orderId }) => ({ orderId }),
});
