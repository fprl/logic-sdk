import type { DatabaseAdapter } from "../../src/index.ts";

/** A tiny transactional store for runtime-agnostic tests. Transactions work on a copy and swap it in on commit. */
export type Store = {
  rows: Record<string, any[]>;
  transaction<T>(work: (tx: Store) => Promise<T>): Promise<T>;
};

function makeStore(rows: Store["rows"]): Store {
  const store: Store = {
    rows,
    async transaction(work) {
      const tx = makeStore(structuredClone(store.rows));
      const result = await work(tx);
      store.rows = tx.rows;
      return result;
    },
  };

  return store;
}

export function memoryDatabase(store = makeStore({})): DatabaseAdapter<Store> & { store: Store } {
  return {
    store,
    db: store,
    transaction: (work) => store.transaction(work),
    nest: (tx) => memoryDatabase(tx),
  };
}
