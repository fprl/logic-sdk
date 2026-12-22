import { z } from "zod";
import { fn as defineFn } from "./init";

// A single-file module: fine for small modules. Definers can have any name.
/** Reserve stock */
export const reserve = defineFn({
  id: "hold",
  input: z.object({ sku: z.string() }),
  handler: async (_, { sku }) => ({ sku }),
});
