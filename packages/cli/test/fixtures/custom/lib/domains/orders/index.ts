import { z } from "zod";
import { fn } from "../../init";
import * as stock from "../stock";

/** Place an order */
export const place = fn({
  input: z.object({ sku: z.string() }),
  handler: async ({ run }, { sku }) => run(stock.reserve, { sku }),
});
