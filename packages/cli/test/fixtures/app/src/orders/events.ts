import { z } from "zod";
import { event } from "../init";

/** An order was confirmed and its stock is held */
export const confirmed = event({ payload: z.object({ orderId: z.uuid() }) });

export const reported = event({ payload: z.string() });
