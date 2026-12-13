import * as stock from "../../app/src/stock";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const options = { modules: { stock }, database };
