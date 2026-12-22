import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
// logic-sdk/testing: createTestRegistry, and t.jobs.
import { z } from "zod";

import { databaseQueue, drizzleAdapter, jobsSchema, type DrizzlePgDatabase } from "../../src/drizzle/pg.ts";
import { init, type Ctx } from "../../src/index.ts";
import { createTestRegistry } from "../../src/testing.ts";
import {
  createRegistry,
  fn,
  cron,
  cronSetup,
  inline,
  items,
  log,
  scheduleSetup,
  setup,
  system,
  type Scope,
} from "../support/app.ts";
import { memoryDatabase, type Store } from "../support/memory-db.ts";

test("testing: rollback per test, stubs, recorded events, frozen time", async () => {
  const { registry, db } = setup();
  const t = createTestRegistry(registry, { now: new Date("2026-07-01T10:00:00Z"), services: { log: [] } });
  const app = t.as({ actor: "ana", locale: "es" }); // bound once, works in every test
  await t.begin();
  await app.run(items.add, { name: "inside" });
  expect(t.events.map((e) => [e.name, e.occurredAt])).toEqual([["items.added", "2026-07-01T10:00:00.000Z"]]);
  expect((t.db as Store).rows.items).toEqual([{ name: "inside" }]);
  t.stub(items.add, async () => ({ name: "stubbed" }));
  expect(await app.run(items.greet, { name: "x" })).toEqual({ name: "stubbed" });
  await t.rollback();
  expect(db.store.rows.items).toEqual(undefined);
});

test("testing: a failing transaction inside a test rolls back only itself", async () => {
  const { registry, services } = setup();
  const t = createTestRegistry(registry, { services });
  await t.begin();
  const app = t.as({ actor: "ana", locale: "es" });
  await app.run(items.add, { name: "keep" });
  await expect(app.run(items.add, { name: "boom" })).rejects.toThrow();
  expect((t.db as Store).rows.items).toEqual([{ name: "keep" }]);
  await t.rollback();
});

test("testing: a failing listener makes run throw, so a test can't pass over it", async () => {
  const { registry, services } = setup();
  const t = createTestRegistry(registry, { services });
  await t.begin();
  const app = t.as({ actor: "a", locale: "es" });
  await expect(app.run(items.add, { name: "listener-fails" })).rejects.toThrow("listener exploded");
  expect((t.db as Store).rows.items).toEqual([{ name: "listener-fails" }]); // the transaction committed, as in production
  await app.run(items.add, { name: "fine" }); // the failure was surfaced once, not carried over
  expect(services.log).toEqual(["added fine (items.added, es)"]);
  await t.rollback();
});

test("testing: an unrelated rejected call does not clear a prior inline failure", async () => {
  const { registry } = setup();
  const t = createTestRegistry(registry);
  const scope = { actor: "a", locale: "es" };
  await t.begin();
  await t.registry.as(scope).run(items.add, { name: "listener-fails" });
  await expect(t.as(scope).run(items.add, { name: "boom" })).rejects.toMatchObject({ code: "items.boom" });
  await expect(t.rollback()).rejects.toThrow("listener exploded");
});

test("testing: perform runs one listener by hand, as a scope; drain and perform throw its failure", async () => {
  const { registry, services } = setup();
  const t = createTestRegistry(registry, { jobs: "manual", services });
  await t.begin();
  expect(await t.jobs.perform(log.onAdded, { name: "p" }, { scope: { actor: "a", locale: "en" } })).toEqual("done");
  expect(services.log).toEqual(["added p (items.added, en)"]);
  await expect(
    t.jobs.perform(log.onAdded, { name: "listener-fails" }, { scope: { actor: "a", locale: "en" } }),
  ).rejects.toThrow("listener exploded");

  await t.as({ actor: "a", locale: "es" }).run(items.add, { name: "listener-fails" });
  await expect(t.jobs.drain()).rejects.toThrow("listener exploded");
  await t.rollback();
});

test("testing: a failed drain leaves work it has not dispatched queued", async () => {
  const { registry, services } = setup();
  const t = createTestRegistry(registry, { jobs: "manual", services });
  await t.begin();
  try {
    const caller = t.as({ actor: "a", locale: "es" });
    await caller.run(items.add, { name: "listener-fails" });
    await caller.run(items.add, { name: "still queued" });
    expect(t.events).toHaveLength(2);
    expect(t.jobs.queued.map((job) => job.listener)).toEqual(["log.onAdded", "log.onAdded"]);
    expect(services.log).toEqual([]);
    await expect(t.jobs.drain()).rejects.toThrow("listener exploded");
    expect(t.jobs.queued).toHaveLength(1);
    await t.jobs.drain();
    expect(services.log).toEqual(["added still queued (items.added, es)"]);
  } finally {
    await t.rollback();
  }
});

test("testing: without begin it says how to set up the hooks; begin twice names concurrency", async () => {
  const { registry } = setup();
  const t = createTestRegistry(registry);
  const app = t.as({ actor: "a", locale: "es" });
  expect(() => app.run(items.list)).toThrow(/No test transaction. Add beforeEach\(\(\) => t.begin\(\)\)/);
  expect(() => t.events).toThrow(/No test transaction/);
  await t.begin();
  await expect(t.begin()).rejects.toThrow(/before t.rollback\(\).*test.concurrent/);
  await t.rollback();
  await t.rollback(); // nothing open: a no-op, so a failed begin doesn't add a second error
});

test("testing: t.jobs.tick runs the crons due at a minute (default: the frozen now), and throws a failure", async () => {
  const { registry, ran } = cronSetup();
  const t = createTestRegistry(registry, { now: new Date("2026-11-23T09:00:00Z") });
  await t.begin();
  await expect(t.jobs.tick()).rejects.toThrow("smtp down"); // reports.broken
  expect(ran).toEqual(["weekly as system"]);
  expect(await t.jobs.tick(new Date("2026-11-27T17:00:00Z"))).toEqual(["reports.friday"]);
  await t.rollback();
});

test("testing: t.jobs.perform(cron) runs that one cron, due or not, for a minute (default: the frozen now)", async () => {
  const { registry, ran, weekly, broken } = cronSetup();
  const t = createTestRegistry(registry, { now: new Date("2026-11-25T12:34:00Z") }); // a Wednesday: weekly isn't due
  await t.begin();
  expect(await t.jobs.perform(weekly)).toBe("done");
  expect(ran).toEqual(["weekly as system"]); // only this cron, not the others
  await expect(t.jobs.perform(broken, { attempt: 2 })).rejects.toThrow("smtp down");
  expect(() => t.jobs.perform(cron({ schedule: "* * * * *", scope: system, handler: async () => {} }))).toThrow(
    /cron that isn't registered/,
  );

  expect(() => t.jobs.perform(weekly, { at: new Date(NaN) })).toThrow(/needs a valid date/);
  await t.rollback();
});

test("testing: t.registry.jobs.invoke runs the cron inline, like a tick; failures throw, so nothing is kept to list", async () => {
  const { registry, ran, weekly, broken } = cronSetup();
  const t = createTestRegistry(registry, { now: new Date("2026-11-25T12:34:00Z") });
  await t.begin();
  await t.registry.jobs.invoke(weekly);
  expect(ran).toEqual(["weekly as system"]);
  await t.registry.jobs.invoke(broken);
  await expect(t.rollback()).rejects.toThrow("smtp down"); // the failure surfaces at the end of the test
  await t.begin();
  await expect(t.registry.jobs.failed()).rejects.toThrow(/can't list failed jobs/);
  await t.rollback();
});

test("testing: the test registry holds what your adapter holds, so a missing database queue fails in tests too", async () => {
  const { registry: onInProcess, book } = scheduleSetup({ jobs: {} });
  const t = createTestRegistry(onInProcess);
  await t.begin();
  await expect(t.as({ actor: "ana", locale: "es" }).run(book, { who: "guest" })).rejects.toThrow(/can't hold jobs/);
  await t.rollback();
});

test("testing: drain runs each waiting job at the time it was due, so one that reschedules itself moves on and stops", async () => {
  const seen: string[] = [];
  const pulse = fn({
    async handler(ctx) {
      seen.push(ctx.now().toISOString().slice(11, 16));
      await ctx.run(rearm);
    },
  });

  const rearm = fn({
    async handler(ctx) {
      await ctx.schedule(pulse, undefined, { delay: 3_600_000 });
    },
  });

  const registry = createRegistry({
    modules: { x: { pulse, rearm } },
    database: { adapter: memoryDatabase() },
    jobs: { adapter: { holds: true, async deliver() {} }, scope: { load: (_ctx, saved) => saved } },
  });

  const t = createTestRegistry(registry, { now: new Date("2026-07-01T10:00:00Z") });
  await t.begin();
  await t.as({ actor: "a", locale: "es" }).run(rearm);
  expect(t.jobs.scheduled.map(({ fn, runAt }) => ({ fn, runAt }))).toEqual([
    { fn: "x.pulse", runAt: "2026-07-01T11:00:00.000Z" },
  ]);

  await t.jobs.drain();
  expect(seen).toEqual([]);
  await t.jobs.drain({ until: new Date("2026-07-01T13:30:00Z") });
  expect(seen).toEqual(["11:00", "12:00", "13:00"]);
  expect(t.jobs.scheduled.map((j) => j.runAt)).toEqual(["2026-07-01T14:00:00.000Z"]);
  await expect(t.jobs.drain({ until: new Date("garbage") })).rejects.toThrow(/needs a valid date/);
  await t.rollback();
});

test("inProcess() refuses attempts above 1, as it refuses a delay; inline tests try once, so a failure fails the test", async () => {
  const { fn, event, listener, cron, createRegistry } = init<{ scope: object; db: Store }>();
  const happened = event({ payload: z.object({}) });
  const go = fn({
    async handler(ctx) {
      await ctx.emit(happened, {});
    },
  });

  let tries = 0;
  const flaky = listener({
    event: () => happened,
    attempts: 3,
    async handler() {
      tries++;
      throw new Error("down");
    },
  });

  const nightly = cron({ schedule: "0 3 * * *", scope: {}, attempts: 2, handler: async () => {} });
  const outcomes: (string | undefined)[] = [];
  expect(() =>
    createRegistry({ modules: { x: { happened, go, flaky } }, database: { adapter: memoryDatabase() } }),
  ).toThrow(
    /x\.flaky has attempts: 3, but your jobs adapter, inProcess\(\), runs each job once\. Use one that retries/,
  );

  expect(() => createRegistry({ modules: { x: { nightly } }, database: { adapter: memoryDatabase() } })).toThrow(
    /x\.nightly has attempts: 2, but your jobs adapter, inProcess\(\), runs each job once/,
  );

  const registry = createRegistry({
    modules: { x: { happened, go, flaky } },
    database: { adapter: memoryDatabase() },
    jobs: inline,
    onError: (_error, info) => void outcomes.push(info.outcome),
  });

  const t = createTestRegistry(registry);
  await t.begin();
  await expect(t.as({}).run(go)).rejects.toThrow("down");
  await t.rollback();
  expect(tries).toBe(1);
  expect(outcomes).toEqual(["failed"]);
});

test("testing: a unique listener's job is dropped while one with its value waits, as in production", async () => {
  const { fn, event, listener, createRegistry } = init<{ scope: { who: string }; db: Store }>();
  const changed = event({ payload: z.object({ product: z.string() }) });
  const change = fn({
    input: changed.payload,
    async handler(ctx, p) {
      await ctx.emit(changed, p);
    },
  });

  const ran: string[] = [];
  const reindex = listener({
    event: () => changed,
    unique: (p) => p.product,
    async handler(_ctx, { product }) {
      ran.push(product);
    },
  });

  const t = createTestRegistry(
    createRegistry({ modules: { shop: { changed, change, reindex } }, database: { adapter: memoryDatabase() } }),
    { jobs: "manual" },
  );

  await t.begin();
  const app = t.as({ who: "ana" });
  await app.run(change, { product: "p1" });
  await app.run(change, { product: "p1" });
  await app.run(change, { product: "p2" });
  await t.jobs.drain();
  expect(ran).toEqual(["p1", "p2"]);
  await t.rollback();
});

test("testing: jobs.scope.load reads the test's transaction, so a job for rows the test wrote isn't discarded", async () => {
  const { fn, event, listener, createRegistry } = init<{ scope: Scope; db: Store }>();
  const opened = event({ payload: z.object({ org: z.string() }) });
  const open = fn({
    input: z.object({ org: z.string() }),
    async handler(ctx, { org }) {
      await ctx.db.transaction(async (tx) => {
        tx.rows.members = [...(tx.rows.members ?? []), { org, actor: ctx.scope.actor }];
        await ctx.emit(opened, { org }, { db: tx });
      });
    },
  });

  const welcomed: string[] = [];
  const welcome = listener({
    event: () => opened,
    async handler(ctx, { org }) {
      welcomed.push(`${org} as ${ctx.scope.actor}`);
    },
  });

  const registry = createRegistry({
    modules: { orgs: { opened, open, welcome } },
    database: { adapter: memoryDatabase() },
    jobs: {
      adapter: { holds: true, async deliver() {} }, // keeps jobs, like a database queue: load is required
      scope: {
        store: (s) => ({ actor: s.actor }),
        // a member today, read through ctx.db
        load: (ctx, saved) =>
          ctx.db.rows.members?.some((m) => m.actor === saved.actor) ? { actor: saved.actor, locale: "es" } : null,
      },
    },
  });

  const t = createTestRegistry(registry, { jobs: "manual" });
  await t.begin();
  const ana = { actor: "ana", locale: "es" };
  await t.as(ana).run(open, { org: "acme" }); // uncommitted: only the test's transaction has her membership
  expect(await t.jobs.perform(welcome, { org: "acme" }, { scope: ana })).toEqual("done");
  expect(await t.jobs.perform(welcome, { org: "acme" }, { scope: { actor: "bo", locale: "es" } })).toEqual("discarded"); // not a member
  expect(welcomed).toEqual(["acme as ana"]);
  await t.rollback();
});

test("testing: services are the test's own, by name; one it didn't pass throws when touched, naming it", async () => {
  const { registry, services: real } = setup(); // the registry's own: a test never reaches them
  const passed = { log: [] as string[] };
  const t = createTestRegistry(registry, { services: passed });
  await t.begin();
  await t.as({ actor: "a", locale: "es" }).run(items.greet, { name: "ana" });
  expect(passed.log).toEqual(["greet ana", "added ana (items.added, es)"]);
  expect(real.log).toEqual([]);
  await t.rollback();

  const none = createTestRegistry(registry); // nothing passed: still never the registry's
  await none.begin();
  await expect(none.as({ actor: "a", locale: "es" }).run(items.greet, { name: "bo" })).rejects.toThrow(
    "[logic-sdk] services.log wasn't passed to createTestRegistry: pass it, createTestRegistry(registry, { services: { log } }).",
  );

  await none.rollback();
  expect(real.log).toEqual([]);
});

test("testing: perform runs a listener that declares its scope as that scope; { scope } is for the others", async () => {
  const s = init<{ scope: { who: string; org?: string }; db: Store }>();
  const woken = s.event({ payload: z.object({ org: z.string() }) });
  const seen: string[] = [];
  const asOrg = s.listener({
    event: () => woken,
    scope: (p) => ({ who: "system", org: p.org }),
    async handler(ctx) {
      seen.push(`${ctx.scope.who} ${ctx.scope.org}`);
    },
  });

  const asEmitter = s.listener({
    event: () => woken,
    async handler(ctx) {
      seen.push(ctx.scope.who);
    },
  });

  const t = createTestRegistry(
    s.createRegistry({ modules: { x: { woken, asOrg, asEmitter } }, database: { adapter: memoryDatabase() } }),
  );

  await t.begin();
  expect(await t.jobs.perform(asOrg, { org: "o1" })).toEqual("done");
  expect(await t.jobs.perform(asEmitter, { org: "o1" }, { scope: { who: "ana" } })).toEqual("done");
  expect(seen).toEqual(["system o1", "ana"]);
  expect(() => t.jobs.perform(asOrg, { org: "o1" }, { scope: { who: "ana" } })).toThrow(
    "[logic-sdk] t.jobs.perform(x.asOrg) got { scope }, but x.asOrg declares its own: leave it out, its jobs run as that.",
  );

  expect(() => t.jobs.perform(asEmitter, { org: "o1" })).toThrow(
    "[logic-sdk] t.jobs.perform(x.asEmitter) needs { scope }: the scope that emitted the event.",
  );

  await t.rollback();
});

const pg = new PGlite();
await pg.exec(jobsSchema);

describe("testing with a jobs table", () => {
  type Config = { scope: object; db: DrizzlePgDatabase };
  const { fn, event, listener, createRegistry } = init<Config>();
  const changed = event({ payload: z.string() });
  const silent = event({ payload: z.string() });
  const trigger = event({ payload: z.object({}) });
  const seen: string[] = [];
  const hear = listener({
    event: () => changed,
    async handler(_ctx, value) {
      seen.push(value);
    },
  });

  const remind = fn({ input: z.string(), async handler() {} });
  const queue = fn({
    input: z.string(),
    handler: (ctx, value) =>
      ctx.db.transaction(async (tx) => {
        await ctx.emit(changed, value, { db: tx });
        await ctx.emit(silent, value, { db: tx });
        await ctx.schedule(remind, value, { delay: 60_000, db: tx });
      }),
  });

  async function queueAfterRollback(ctx: Ctx<Config>) {
    await expect(
      ctx.db.transaction(async (tx) => {
        await ctx.run(queue, "inner", { db: tx });
        throw new Error("rollback savepoint");
      }),
    ).rejects.toThrow("rollback savepoint");

    await ctx.db.transaction((tx) => ctx.run(queue, "outer", { db: tx }));
  }

  const book = fn({ handler: queueAfterRollback });
  const fails = fn({
    async handler(ctx) {
      await ctx.db.transaction((tx) => ctx.emit(changed, "committed", { db: tx }));
      throw new Error("after commit");
    },
  });

  const send = fn({
    handler: async (ctx) => {
      await ctx.emit(trigger, {});
    },
  });

  const followUp = listener({ event: () => trigger, handler: queueAfterRollback });
  const t = createTestRegistry(
    createRegistry({
      modules: { x: { changed, silent, trigger, hear, remind, queue, book, fails, send, followUp } },
      database: { adapter: drizzleAdapter(drizzle({ client: pg })) },
      jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
    }),
  );

  beforeEach(async () => {
    seen.length = 0;
    await t.begin();
  });

  afterEach(() => t.rollback());

  test("a caught savepoint rollback drops its events and scheduled calls", async () => {
    await t.as({}).run(book);
    expect(t.events.map(({ name, payload }) => [name, payload])).toEqual([
      ["x.changed", "outer"],
      ["x.silent", "outer"],
    ]);

    expect(seen).toEqual(["outer"]);
    expect(t.jobs.scheduled.map(({ input }) => input)).toEqual(["outer"]);
  });

  test("a committed event is recorded and delivered even when its caller throws", async () => {
    await expect(t.as({}).run(fails)).rejects.toThrow("after commit");
    expect(t.events.map(({ payload }) => payload)).toEqual(["committed"]);
    expect(seen).toEqual(["committed"]);
  });

  test("a listener's caught savepoint rollback drops its events and scheduled calls", async () => {
    await t.as({}).run(send);
    expect(t.events.map(({ name, payload }) => [name, payload])).toEqual([
      ["x.trigger", {}],
      ["x.changed", "outer"],
      ["x.silent", "outer"],
    ]);

    expect(seen).toEqual(["outer"]);
    expect(t.jobs.scheduled.map(({ input }) => input)).toEqual(["outer"]);
  });
});

test("testing: a nested call that wasn't handed a db delivers when it ends, as in production", async () => {
  const { fn, event, listener, createRegistry } = init<{ scope: { who: string }; db: DrizzlePgDatabase }>();
  const seen: string[] = [];
  const submitted = event({ payload: z.object({}) });
  const charge = listener({
    event: () => submitted,
    async handler() {
      seen.push("charged");
    },
  });

  const submit = fn({
    handler: (ctx) =>
      ctx.db.transaction(async (tx) => {
        await ctx.emit(submitted, {}, { db: tx });
      }),
  });

  const root = fn({
    async handler(ctx) {
      await ctx.run(submit);
      seen.push("after submit");
    },
  });

  const registry = createRegistry({
    modules: { x: { submitted, charge, submit, root } },
    database: { adapter: drizzleAdapter(drizzle({ client: pg })) },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  await registry.as({ who: "ana" }).run(root);
  const t = createTestRegistry(registry);
  await t.begin();
  try {
    await t.as({ who: "ana" }).run(root);
  } finally {
    await t.rollback();
  }

  expect(seen).toEqual(["charged", "after submit", "charged", "after submit"]);
});
