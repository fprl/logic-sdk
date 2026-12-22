import { createRegistry } from "../logic";
import * as orders from "../orders";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };
const config = { app: { url: "https://shop.test" }, orders: { maxItems: 10, currency: "EUR", tags: [] } };

export const registry = createRegistry({ modules: { orders }, database, config });
