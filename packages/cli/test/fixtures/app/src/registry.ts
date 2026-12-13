import { databaseQueue } from "logic-sdk/postgres";
import { createRegistry } from "./init";
import { modules } from "./modules";

const rows = { rows: [] };
const database = {
  adapter: {
    db: rows,
    transaction: <T>(fn: (tx: typeof rows) => Promise<T>) => fn(rows),
    query: async () => [],
  },
};

export const registry = createRegistry({ modules, database, jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } } });
