import { createRegistry } from "./init";
import * as mail from "./mail";
import * as orders from "./orders";
import * as stock from "./stock";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules: { stock, orders, mail }, database });
