import { createRegistry, type Db } from "../init";
import { modules } from "../modules";

const db: Db = { rows: [], transaction: (work) => work(db) };
const database = { adapter: { db, transaction: db.transaction } };

// The CLI reads this file without running it.
export const registry = createRegistry({ modules, database });
