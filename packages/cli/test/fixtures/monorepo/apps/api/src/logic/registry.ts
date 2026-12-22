import { createRegistry } from "@acme/logic/init";
import * as bookings from "@acme/logic/bookings";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules: { bookings }, database });
