import { z } from "zod";
import { error } from "../logic";

/** The stay is shorter than the property allows. */
export const minNights = error({ details: z.object({ minNights: z.number(), nights: z.number() }), message: (d) => `Stay at least ${d.minNights} nights` });
