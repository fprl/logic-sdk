import { z } from "zod";
import { error } from "../logic";

/** Not enough left. */
export const outOfStock = error({ kind: "conflict", details: z.object({ sku: z.string() }), message: (d) => `${d.sku} is out of stock` });
/** No product with that SKU. */
export const unknownProduct = error({ details: z.object({ sku: z.string() }), message: (d) => `There's no ${d.sku}` });
