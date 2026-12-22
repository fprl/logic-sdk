import { PGlite } from "@electric-sql/pglite";
import { beforeEach, expect, test } from "bun:test";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { z } from "zod";

import { databaseQueue, drizzleAdapter, jobsSchema, jobsTable, type DrizzlePgDatabase } from "../../src/drizzle/pg.ts";
import { init, inProcess, type JobsAdapter } from "../../src/index.ts";

const pg = new PGlite();
await pg.exec(jobsSchema + "CREATE TABLE items (name text NOT NULL)");
const db = drizzle({ client: pg });
const items = pgTable("items", { name: text().notNull() });
const scope = { actor: "ana" };
const { fn, event, listener, cron, createRegistry } = init<{ scope: typeof scope; db: DrizzlePgDatabase }>();
const added = event({ payload: z.string() });
const seen: string[] = [];
const react = listener({
  event: () => added,
  async handler(_ctx, name) {
    seen.push(name);
  },
});

const names = async () => (await db.select().from(items)).map((r) => r.name);
const leaf = fn({
  input: z.string(),
  async handler(ctx, name) {
    await ctx.db.insert(items).values({ name });
    await ctx.emit(added, name);
  },
});

const middle = fn({
  input: z.string(),
  async handler(ctx, name) {
    await ctx.run(leaf, name);
  },
});

function setup(modules: Record<string, object>, adapter: JobsAdapter = databaseQueue()) {
  return createRegistry({
    modules: { x: { added, react, leaf, middle, ...modules } },
    database: { adapter: drizzleAdapter(db) },
    jobs: { adapter, scope: { load: (_ctx, saved) => saved } },
  });
}

beforeEach(async () => {
  await pg.exec("TRUNCATE items, logic_jobs, logic_cron_runs");
  seen.length = 0;
});

test("a fn needs no database and can emit to a listener", async () => {
  const d = init<{ scope: object }>();
  const said = d.event({ payload: z.string() });
  const read = d.fn({
    input: z.string(),
    authorize: () => true,
    async handler(ctx, value) {
      return (await ctx.emit(said, value)).payload;
    },
  });

  const got: string[] = [];
  const hear = d.listener({
    event: () => said,
    async handler(_ctx, value) {
      got.push(value);
    },
  });

  const kinds: string[] = [];
  const app = d
    .createRegistry({
      modules: { x: { said, read, hear } },
      wrap: (call, next) => {
        kinds.push(call.kind);
        return next();
      },
    })
    .as({});

  expect(await app.try(read, "hello")).toEqual({ ok: true, value: "hello" });
  expect(got).toEqual(["hello"]);
  expect(kinds).toEqual(["fn", "listener"]);
});

test("a handed transaction reaches nested functions and rolls back their writes and jobs", async () => {
  const reminder = fn({
    async handler() {
      seen.push("scheduled");
    },
  });

  const book = fn({
    async handler(ctx) {
      await ctx.db.transaction(async (tx) => {
        await ctx.run(middle, "inner", { db: tx });
        await ctx.schedule(reminder, undefined, { delay: 0, db: tx });
        throw new Error("rollback");
      });
    },
  });

  const app = setup({ book, reminder }).as(scope);
  await expect(app.run(book)).rejects.toThrow("rollback");
  expect(await names()).toEqual([]);
  expect(seen).toEqual([]);
  expect(await db.select().from(jobsTable)).toEqual([]);
});

test("a caught savepoint failure rolls back only its own writes and jobs", async () => {
  const child = fn({
    async handler(ctx) {
      await ctx.db.transaction(async (tx) => {
        await ctx.run(middle, "inner", { db: tx });
        throw new Error("rollback savepoint");
      });
    },
  });

  const book = fn({
    async handler(ctx) {
      await ctx.db.transaction(async (tx) => {
        await ctx.run(leaf, "outer", { db: tx });
        await expect(ctx.run(child, undefined, { db: tx })).rejects.toThrow("rollback savepoint");
      });
    },
  });

  await setup({ child, book }).as(scope).run(book);
  expect(await names()).toEqual(["outer"]);
  expect(seen).toEqual(["outer"]);
});

test("an emit and schedule on the registry's database outside a transaction are saved and delivered", async () => {
  const reminder = fn({
    async handler() {
      seen.push("scheduled");
    },
  });

  const book = fn({
    async handler(ctx) {
      const emitted = await ctx.emit(added, "outside");
      expect(await db.select().from(jobsTable)).toMatchObject([{ id: `x.react@${emitted.id}` }]);
      await ctx.schedule(reminder, undefined, { delay: 0 });
      expect(seen).toEqual([]);
    },
  });

  await setup({ reminder, book }).as(scope).run(book);
  expect(seen).toEqual(["outside", "scheduled"]);
});

test("a committed emit survives a later throw with a jobs table and is dropped without one", async () => {
  const book = fn({
    async handler(ctx) {
      await ctx.db.transaction((tx) => ctx.emit(added, "committed", { db: tx }));
      throw new Error("later failure");
    },
  });

  await expect(setup({ book }).as(scope).run(book)).rejects.toThrow("later failure");
  expect(seen).toEqual(["committed"]);
  seen.length = 0;
  await expect(setup({ book }, inProcess()).as(scope).run(book)).rejects.toThrow("later failure");
  expect(seen).toEqual([]);
});

test("jobs of a call handed a db wait until the outer call ends", async () => {
  const reminder = fn({
    async handler() {
      seen.push("scheduled");
    },
  });

  const book = fn({
    async handler(ctx) {
      await ctx.db.transaction(async (tx) => {
        await ctx.run(leaf, "nested", { db: tx });
        await ctx.schedule(reminder, undefined, { delay: 0, db: tx });
        expect(seen).toEqual([]);
      });

      expect(seen).toEqual([]);
    },
  });

  await setup({ book, reminder }).as(scope).run(book);
  expect(await names()).toEqual(["nested"]);
  expect(seen).toEqual(["nested", "scheduled"]);
});

test("scope and signal are inherited alongside db", async () => {
  const controller = new AbortController();
  const check = fn({
    authorize: (s) => s.actor === "other",
    async handler(ctx) {
      expect(ctx.signal).toBe(controller.signal);
      await ctx.db.insert(items).values({ name: ctx.scope.actor });
    },
  });

  const book = fn({
    async handler(ctx) {
      await ctx.db.transaction((tx) =>
        ctx.run(check, undefined, { db: tx, scope: { actor: "other" }, signal: controller.signal }),
      );
    },
  });

  await setup({ check, book }).as(scope).run(book);
  expect(await names()).toEqual(["other"]);
  controller.abort();
  await expect(setup({ check, book }).as(scope).run(book)).rejects.toThrow();
  expect(await names()).toEqual(["other"]);
});

test("listeners and crons can use their db and emit", async () => {
  const incoming = event({ payload: z.string() });
  const receive = listener({
    event: () => incoming,
    async handler(ctx, name) {
      await ctx.db.transaction(async (tx) => {
        await tx.insert(items).values({ name });
        await ctx.emit(added, name, { db: tx });
      });
    },
  });

  const daily = cron({
    schedule: "0 9 * * *",
    scope,
    async handler(ctx) {
      await ctx.db.transaction(async (tx) => {
        await tx.insert(items).values({ name: "cron" });
        await ctx.emit(added, "cron", { db: tx });
      });
    },
  });

  const send = fn({
    async handler(ctx) {
      await ctx.emit(incoming, "listener");
    },
  });

  const registry = setup({ incoming, receive, daily, send });
  await registry.as(scope).run(send);
  await registry.jobs.invoke(daily);
  expect(await names()).toEqual(["listener", "cron"]);
  expect(seen).toEqual(["listener", "cron"]);
});
