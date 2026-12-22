// Policies: `authorize` on every call, before validation, before a transaction opens.
import { expect, test } from "bun:test";

import { createRegistry, add, items, fn, regSetup, setup } from "../support/app.ts";
import { memoryDatabase } from "../support/memory-db.ts";

test("a function's check runs on every call, nested ones too", async () => {
  const { registry, db } = setup();
  const anon = registry.as({ actor: null, locale: "es" });
  await expect(anon.run(items.add, { name: "x" })).rejects.toMatchObject({
    kind: "forbidden",
    code: "items.add.forbidden",
  });

  // greet is internal (no check), but the add it runs has a policy: still checked, so a narrowed scope never lies
  await expect(anon.run(items.greet, { name: "y" })).rejects.toMatchObject({ kind: "forbidden" });
  expect(db.store.rows.items).toEqual(undefined);
});

test("a policy must return exactly true: truthy or a Promise is a denial", async () => {
  const truthy = fn({ authorize: (() => "yes") as any, handler: async () => 1 });
  const asyncy = fn({ authorize: (async () => true) as any, handler: async () => 1 });
  const r = createRegistry({ modules: { p: { truthy, asyncy } }, database: { adapter: memoryDatabase() } });
  const app = r.as({ actor: "a", locale: "es" });
  await expect(app.run(truthy)).rejects.toMatchObject({ kind: "forbidden", code: "p.truthy.forbidden" });
  await expect(app.run(asyncy)).rejects.toMatchObject({ kind: "forbidden", code: "p.asyncy.forbidden" });
});

test("authorize runs before validation: anonymous callers never see a protected function's schema errors", async () => {
  const { d } = regSetup();
  // @ts-expect-error invalid on purpose
  await expect(d.as({ actor: null, locale: "es" }).run(add, { name: 1 })).rejects.toMatchObject({ kind: "forbidden" });
});
