import { z } from "zod";
import { error } from "../logic";

/** Only a pending booking can be confirmed or paid. */
export const notPending = error({ details: z.object({ status: z.string() }), message: (d) => `The booking is ${d.status}, not pending` });
/** It was cancelled already. */
export const alreadyCancelled = error({ message: "The booking is already cancelled" });
/** Another booking holds those dates. */
export const datesUnavailable = error({ kind: "conflict", message: "Those dates are taken" });
