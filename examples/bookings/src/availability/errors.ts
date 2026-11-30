import { z } from "zod";
import { error } from "../logic";

/** Another hold overlaps those dates. */
export const datesUnavailable = error({ kind: "conflict", details: z.object({ from: z.string(), to: z.string() }), message: "$from to $to is taken" });
