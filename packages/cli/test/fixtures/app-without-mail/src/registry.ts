import { createRegistry } from "../../app/src/init";
import { ordersOnly as modules } from "../../app/src/modules";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules, database });
