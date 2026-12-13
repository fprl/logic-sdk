import { createRegistry } from "./init";
import { modules } from "./modules";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

// The CLI reads this file without running it.
export const registry = createRegistry({ modules, database });
