// Transactions: what a failure undoes.
import { expect, test } from "bun:test";

import { items, setup } from "../support/app.ts";

test("failed transaction: nothing written, no events", async () => {
  const { app, services, db } = setup();
  await expect(app.run(items.add, { name: "boom" })).rejects.toMatchObject({ code: "items.boom" });
  expect(db.store.rows.items).toEqual(undefined);
  expect(services.log).toEqual([]);
});
