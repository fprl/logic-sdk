import { z } from "zod";
import { error } from "../logic";

/** More items than `config.orders.maxItems`. */
export const tooManyItems = error({ details: z.object({ max: z.number() }), message: (d) => `At most ${d.max} items per order` });
/** Someone changed the order first: the loser rolls back, stock included. */
export const changed = error({ kind: "conflict", message: "The order changed meanwhile" });
/** It was cancelled already. */
export const alreadyCancelled = error({ message: "The order is already cancelled" });
/** Only a placed order ships. */
export const notPlaced = error({ details: z.object({ status: z.string() }), message: (d) => `The order is ${d.status}, not placed` });
