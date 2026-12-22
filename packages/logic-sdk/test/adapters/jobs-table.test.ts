import { PGlite } from "@electric-sql/pglite";
import { beforeEach, expect, setSystemTime, test } from "bun:test";
import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { z } from "zod";

import {
  cronRunsTable,
  databaseQueue,
  drizzleAdapter,
  jobsSchema,
  jobsTable,
  outbox,
  type DrizzlePgDatabase,
} from "../../src/drizzle/pg.ts";
import { init, type JobsAdapter } from "../../src/index.ts";

// The real Postgres engine, in process, with the schema we ship.
const pg = new PGlite();
await pg.exec(`
  ${jobsSchema}
  CREATE TABLE items (name text PRIMARY KEY);
`);

const db = drizzle({ client: pg });
const database = drizzleAdapter(db);
const items = pgTable("items", { name: text("name").primaryKey() });

type Scope = { actor: string };
const { fn, event, listener, cron, error, createRegistry } = init<{ scope: Scope; db: DrizzlePgDatabase }>();

const added = event({ payload: z.object({ name: z.string() }) });
const no = error();
const add = fn({
  input: z.object({ name: z.string() }),
  handler: (ctx, { name }) =>
    ctx.db.transaction(async (tx) => {
      await tx.insert(items).values({ name });
      await ctx.emit(added, { name }, { db: tx });
      if (name === "rolled-back") throw ctx.error(no);
    }),
});

let throws = false;
const ran: string[] = [];
const react = listener({
  event: () => added,
  attempts: 2,
  async handler(ctx, { name }) {
    ran.push(`${name}#${ctx.event.attempt}`);
    if (throws) throw new Error("smtp down");
  },
});

const rows = () => db.select().from(jobsTable);
const makeDue = () => db.update(jobsTable).set({ availableAt: sql`now() - interval '1 second'` });
function setup(jobs: JobsAdapter = databaseQueue()) {
  const registry = createRegistry({
    modules: { x: { added, no, add, react } },
    database: { adapter: database },
    jobs: { adapter: jobs, scope: { load: (_ctx, saved) => saved } },
    onError: () => {},
  });

  return { registry, app: registry.as({ actor: "ana" }) };
}

beforeEach(async () => {
  await pg.exec("TRUNCATE logic_jobs, logic_cron_runs, items");
  throws = false;
  ran.length = 0;
});

test("emit and schedule write their rows at the call and deliver only after commit", async () => {
  const remind = fn({
    async handler() {
      ran.push("remind");
    },
  });

  const queue = fn({
    handler: (ctx) =>
      ctx.db.transaction(async (tx) => {
        const emitted = await ctx.emit(added, { name: "lamp" }, { db: tx });
        expect(await tx.select().from(jobsTable)).toMatchObject([{ id: `x.react@${emitted.id}` }]);
        await ctx.schedule(remind, undefined, { delay: 0, db: tx });
        expect(await tx.select().from(jobsTable)).toHaveLength(2);
        expect(ran).toEqual([]);
      }),
  });

  const registry = createRegistry({
    modules: { x: { added, react, remind, queue } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  await registry.as({ actor: "ana" }).run(queue);
  expect(ran).toEqual(["lamp#1", "remind"]);
  expect(await rows()).toEqual([]);
});

test("a job whose scope can't be loaded is discarded: its row is deleted and the sweep counts it", async () => {
  let gone = false;
  const registry = createRegistry({
    modules: { x: { added, no, add, react } },
    database: { adapter: database },
    onError: () => {},
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, s) => (gone ? null : s) } },
  });

  throws = true;
  await registry.as({ actor: "ana" }).run(add, { name: "lamp" }); // first try fails: the row waits for a retry
  gone = true; // the account was offboarded meanwhile
  await makeDue();
  expect(await registry.jobs.sweep()).toEqual({ done: 0, failed: 0, discarded: 1, retrying: 0 });
  expect(await rows()).toEqual([]);
  expect(ran).toEqual(["lamp#1"]);
});

test("a last try that never finished is failed on the next sweep, without running again", async () => {
  const { app, registry } = setup({ ...databaseQueue(), deliver: async () => {} }); // committed, then the process died
  await app.run(add, { name: "rug" });
  await db.update(jobsTable).set({ attempts: 2 }); // it died on its second and last try too
  await makeDue();
  expect(await registry.jobs.sweep()).toEqual({ done: 0, failed: 1, discarded: 0, retrying: 0 });
  expect(ran).toEqual([]);
  expect(await rows()).toMatchObject([{ status: "failed", attempts: 3 }]);
});

test("databaseQueue() takes the registry's database: none is refused, and one adapter can't serve two databases", () => {
  const scope = { load: (_ctx: unknown, saved: Scope) => saved };
  expect(() => createRegistry({ modules: {}, jobs: { scope, adapter: databaseQueue() } } as never)).toThrow(
    "[logic-sdk] databaseQueue() writes jobs with SQL, so it needs createRegistry({ database: { adapter } }) with an adapter that runs SQL (`query`). See Adapters, Other ORMs in the docs.",
  );

  const queue = databaseQueue();
  createRegistry({ modules: {}, database: { adapter: database }, jobs: { scope, adapter: queue } });
  const other = drizzleAdapter(drizzle({ client: pg }));
  expect(() => createRegistry({ modules: {}, database: { adapter: other }, jobs: { scope, adapter: queue } })).toThrow(
    /already connected to another registry's database/,
  );
});

test("a rolling deploy: the old server puts a job it has no code for back, and the new one runs it", async () => {
  const server = (mods: Record<string, object>) =>
    createRegistry({
      modules: mods,
      database: { adapter: database },
      jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
      onError: () => {},
    });

  const oldServer = server({ x: { added, add } });
  const newServer = server({ x: { added, no, add, react } });
  const envelope = {
    id: "e",
    name: "x.added",
    payload: { name: "desk" },
    scope: { actor: "ana" },
    occurredAt: "",
    depth: 1,
  };

  await db.insert(jobsTable).values({
    id: "x.react@e",
    job: { kind: "delivery", id: "x.react@e", listener: "x.react", envelope, attempts: 2 },
  });

  expect(await oldServer.jobs.sweep()).toEqual({ done: 0, failed: 0, discarded: 0, retrying: 1 });
  expect(await rows()).toMatchObject([
    { status: "pending", lastError: expect.stringMatching(/x\.react isn't a registered listener/) },
  ]);

  await makeDue();
  expect(await newServer.jobs.sweep()).toEqual({ done: 1, failed: 0, discarded: 0, retrying: 0 });
  expect(ran).toEqual(["desk#2"]);
});

test("crons: several servers ticking the same minute run each cron once, and old runs are pruned", async () => {
  const tidy = fn({
    handler: (ctx) =>
      ctx.db.transaction(async (tx) => {
        await tx.insert(items).values({ name: `tidied ${ran.length}` });
        ran.push("tidy");
      }),
  });

  const nightly = cron({ schedule: "0 3 * * *", scope: { actor: "system" }, handler: (ctx) => ctx.run(tidy) });
  const make = () =>
    createRegistry({
      modules: { x: { tidy, nightly } },
      database: { adapter: database },
      jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
    });

  await db.insert(cronRunsTable).values({ id: "x.nightly@old", ranAt: new Date("2026-01-01T00:00:00Z") });

  const at = new Date("2026-11-23T03:00:00Z");
  await Promise.all([make().jobs.tick(at), make().jobs.tick(at), make().jobs.tick(at)]);
  await make().jobs.tick(at); // a trigger delivered again, later
  expect(ran).toEqual(["tidy"]);
  expect(await db.select({ id: cronRunsTable.id }).from(cronRunsTable)).toEqual([{ id: "x.nightly@20261123T0300Z" }]);
  expect(await rows()).toEqual([]); // ran and deleted
});

test("ctx.schedule replace: the waiting call with the same input becomes the new one; one that started isn't touched", async () => {
  const remind = fn({
    input: z.object({ bookingId: z.string(), channel: z.string() }),
    async handler(_ctx, { bookingId }) {
      ran.push(`remind ${bookingId}`);
    },
  });

  const book = fn({
    input: z.object({
      booking: z.string(),
      delay: z.number(),
      channel: z.string().optional(),
      swap: z.boolean().optional(),
    }),
    async handler(ctx, { booking, delay, channel = "email", swap }) {
      // keys in another order are still the same input
      await ctx.schedule(remind, swap ? { channel, bookingId: booking } : { bookingId: booking, channel }, {
        delay,
        replace: true,
      });
    },
  });

  const registry = createRegistry({
    modules: { x: { remind, book, no } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  const app = registry.as({ actor: "ana" });
  await app.run(book, { booking: "b1", delay: 3_600_000 });
  const [first] = await rows();
  await app.run(book, { booking: "b1", delay: 7_200_000, swap: true }); // the dates changed
  await app.run(book, { booking: "b2", delay: 3_600_000 }); // another booking keeps its own
  await app.run(book, { booking: "b2", delay: 3_600_000, channel: "sms" }); // another input too
  const waiting = await rows();
  const b1 = waiting.find((r) => (r.job as { input: { bookingId: string } }).input.bookingId === "b1")!;
  expect(waiting).toHaveLength(3);
  expect(b1.id).not.toBe(first!.id); // the newer call's id
  expect(b1.availableAt.getTime() - Date.now()).toBeGreaterThan(7000_000);

  await db.update(jobsTable).set({ attempts: 1 }); // claimed: all have started
  await app.run(book, { booking: "b1", delay: 0 }); // so this one runs on its own
  expect(ran).toEqual(["remind b1"]);
  expect((await rows()).filter((r) => r.uniqueKey === b1.uniqueKey)).toHaveLength(1); // the started one stays
});

test("ctx.schedule replace: due now, it takes over the waiting row and runs once, under the new id", async () => {
  const remind = fn({
    input: z.object({ bookingId: z.string() }),
    async handler(_ctx, { bookingId }) {
      ran.push(`remind ${bookingId}`);
    },
  });

  const book = fn({
    input: z.object({ delay: z.number(), twice: z.boolean().optional() }),
    handler: (ctx, { delay, twice }) =>
      ctx.db.transaction(async (tx) => {
        if (twice) await ctx.schedule(remind, { bookingId: "b1" }, { delay: delay + 60_000, replace: true, db: tx });
        await ctx.schedule(remind, { bookingId: "b1" }, { delay, replace: true, db: tx });
      }),
  });

  const registry = createRegistry({
    modules: { x: { remind, book, no } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  const app = registry.as({ actor: "ana" });
  await app.run(book, { delay: 3_600_000, twice: true });
  const waiting = await rows();
  expect(waiting).toHaveLength(1);
  expect(waiting[0]!.availableAt.getTime() - Date.now()).toBeLessThan(3601_000); // the later call's time
  await app.run(book, { delay: 0 });
  expect(ran).toEqual(["remind b1"]);
  expect(await rows()).toEqual([]); // the waiting one was replaced, then ran and was deleted
});

test("retry of a failed call drops its key, so it doesn't collide with the one waiting in its place", async () => {
  let failing = true;
  const remind = fn({
    input: z.object({ bookingId: z.string() }),
    async handler(ctx) {
      if (failing) throw ctx.error(no);
    },
  });

  const book = fn({
    input: z.object({ delay: z.number() }),
    async handler(ctx, { delay }) {
      await ctx.schedule(remind, { bookingId: "b1" }, { delay, replace: true });
    },
  });

  const registry = createRegistry({
    modules: { x: { remind, book, no } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
    onError: () => {},
  });

  const app = registry.as({ actor: "ana" });
  await app.run(book, { delay: 0 }); // runs now and fails for good: kept
  const [failed] = await rows();
  failing = false;
  await app.run(book, { delay: 3_600_000 }); // the booking moved: a new one waits with the same key
  expect(await registry.jobs.retry(failed!.id)).toBe(true);
  const byId = Object.fromEntries((await rows()).map((r) => [r.id, [r.status, r.uniqueKey]]));
  expect(byId[failed!.id]).toEqual(["pending", null]); // back in line, no longer replaceable
  expect(Object.values(byId)).toContainEqual(["pending", failed!.uniqueKey]); // the one waiting kept its key
});

test("a slow first job doesn't fail the next: a sweep runs that one meanwhile, as its first try", async () => {
  let swept: unknown;
  const first = listener({
    event: () => added,
    async handler() {
      await db
        .update(jobsTable)
        .set({ availableAt: sql`now() - interval '1 second'` })
        .where(sql`attempts = 0`); // past its pickup time

      swept = await registry.jobs.sweep();
    },
  });

  const second = listener({
    event: () => added,
    async handler(ctx) {
      ran.push(`second#${ctx.event.attempt}`);
    },
  });

  const registry = createRegistry({
    modules: { x: { added, add, first, second } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  await registry.as({ actor: "ana" }).run(add, { name: "desk" });
  expect(swept).toEqual({ done: 1, failed: 0, discarded: 0, retrying: 0 });
  expect(ran).toEqual(["second#1"]);
  expect(await rows()).toEqual([]);
});

for (const when of ["waiting to run", "running again"] as const) {
  test(`after retry(id), the runner that lost the job can't finish it while it's ${when}`, async () => {
    const once = listener({
      event: () => added,
      async handler() {
        const [row] = await rows();
        await db.update(jobsTable).set({ status: "failed" }); // its lease ran out and a sweep failed it
        await registry.jobs.retry(row!.id);
        if (when === "running again") await db.update(jobsTable).set({ attempts: 1, receipt: "the new run's" }); // the same attempt number again
      },
    });

    const registry = createRegistry({
      modules: { x: { added, add, once } },
      database: { adapter: database },
      jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
    });

    await registry.as({ actor: "ana" }).run(add, { name: "desk" }); // the first run returns, done
    expect(await rows()).toMatchObject([{ status: "pending" }]);
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a job slower than its lease stays its runner's: the lease extends while it runs", async () => {
  let swept: unknown;
  const slow = listener({
    event: () => added,
    async handler() {
      await sleep(900); // twice the lease
      swept = await registry.jobs.sweep();
      ran.push("slow");
    },
  });

  const registry = createRegistry({
    modules: { x: { added, add, slow } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue({ lease: 450 }), scope: { load: (_ctx, saved) => saved } },
  });

  await registry.as({ actor: "ana" }).run(add, { name: "desk" });
  expect(swept).toEqual({ done: 0, failed: 0, discarded: 0, retrying: 0 }); // nothing was free to take
  expect(ran).toEqual(["slow"]);
  expect(await rows()).toEqual([]); // and it finished as a success
});

test("extending stops after 15 minutes, so a hung job is taken over in the end", async () => {
  const before: string[] = [];
  const hung = listener({
    event: () => added,
    async handler() {
      setSystemTime(new Date(Date.now() + 16 * 60_000));
      await sleep(100); // an extension already on its way lands
      before.push((await rows())[0]!.availableAt.toISOString());
      await sleep(250); // a few more turns of the timer
      before.push((await rows())[0]!.availableAt.toISOString());
    },
  });

  const registry = createRegistry({
    modules: { x: { added, add, hung } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue({ lease: 150 }), scope: { load: (_ctx, saved) => saved } },
  });

  try {
    await registry.as({ actor: "ana" }).run(add, { name: "desk" });
  } finally {
    setSystemTime();
  }

  expect(before).toHaveLength(2);
  expect(before[1]).toBe(before[0]);
});

test("a retry's backoff stands: no extension lands after it", async () => {
  const flaky = listener({
    event: () => added,
    attempts: 2,
    async handler() {
      await sleep(120);
      throw new Error("down");
    },
  });

  const registry = createRegistry({
    modules: { x: { added, add, flaky } },
    database: { adapter: database },
    jobs: { adapter: databaseQueue({ lease: 150, backoff: () => 600_000 }), scope: { load: (_ctx, saved) => saved } },
    onError: () => {},
  });

  await registry.as({ actor: "ana" }).run(add, { name: "desk" });
  await sleep(120);
  expect((await rows())[0]!.availableAt.getTime() - Date.now()).toBeGreaterThan(590_000);
});

test("an outbox refuses a queue that writes in your transaction itself: it would hand its jobs to nothing", () => {
  const transactional = { async enqueue() {}, async deliver() {} };
  expect(() => outbox(transactional)).toThrow(
    "[logic-sdk] outbox(queue) got a queue that writes its jobs in your transaction itself (it has `enqueue`): use it on its own, without an outbox.",
  );
});
