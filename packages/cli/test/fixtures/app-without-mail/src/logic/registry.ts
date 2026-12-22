import { createRegistry, type Db } from "../../../app/src/init";
import { ordersOnly as modules } from "../../../app/src/modules";

const db: Db = { rows: [], transaction: (work) => work(db) };
const database = { adapter: { db, transaction: db.transaction } };

export const registry = createRegistry({ modules, database });
