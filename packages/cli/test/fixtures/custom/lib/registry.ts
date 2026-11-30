import { createRegistry } from "./init";
import * as orders from "./domains/orders";
import * as stock from "./domains/stock";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules: { orders, stock }, database });
