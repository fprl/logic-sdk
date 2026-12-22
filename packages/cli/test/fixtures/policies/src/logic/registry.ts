import { createRegistry } from "../init";
import * as orders from "../orders";
import * as stock from "../stock";

const rows = { rows: [], run() {} };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules: { orders, stock }, database });
