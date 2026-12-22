// A whole module in one file: functions, event and listener.
import { z } from "zod";
import { event, fn, listener } from "./init";
import * as stock from "./stock";

// An explicit id: what jobs store, so the export can be renamed
export const placed = event({ id: "created", payload: z.object({ sku: z.string() }) });

/** Place an order */
export const place = fn({
  input: z.object({ sku: z.string() }),
  async handler({ run, emit }, { sku }) {
    const queued = await emit(placed, { sku }); // what it returns is still read as an emit
    return run(stock.reserve, { sku: queued.payload.sku });
  },
});

/** Reacts to placed */
export const notify = listener({ id: "email", event: () => placed, when: () => true, handler: async () => {} });
