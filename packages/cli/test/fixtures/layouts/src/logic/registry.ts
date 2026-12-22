import { createRegistry } from "../init";
import * as files from "../files";
import * as stock from "../stock";

const rows = { rows: [] };
const database = { adapter: { db: rows, transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows) } };

export const registry = createRegistry({ modules: { files, stock }, database });
