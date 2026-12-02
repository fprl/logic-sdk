// A mutation's ctx after its transaction ended (an await the handler didn't wait for): refused, the same on every
// adapter. Drivers differ on their own: node-postgres runs it on the connection it gave back (ended-transaction.pg.test.ts).
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { pgTable, text } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { expect, test } from "bun:test";
import { z } from "zod";
import { drizzleAdapter, type DrizzleDb } from "../../src/drizzle/pg.ts";
import { init } from "../../src/index.ts";

const db = drizzle({ client: new PGlite() });
await db.execute(sql`create table ended (v text)`);
const endedTable = pgTable("ended", { v: text() });
const { query, mutation, event, createRegistry } = init<{ scope: object; db: DrizzleDb<typeof db> }>();
// settled where it starts, so a refusal is a value the test reads, not an unhandled rejection
const later = (work: () => unknown): Promise<string> =>
  new Promise((r) => setTimeout(r, 5)).then(work).then(() => "ran", (e: Error) => e.message);
const rows = async () => (await db.execute(sql`select v from ended order by v`)).rows.map((r) => r.v);
const ended = /was used after m\.\w+ returned, when its transaction had ended/;

const happened = event({ payload: z.object({}) });
const count = query({ async handler(ctx) { return (await ctx.db.select({ v: endedTable.v }).from(endedTable)).length; } });
const other = mutation({ async handler() {} });

test("once its transaction ended, a mutation's ctx refuses db, emit, schedule and run, and nothing is written", async () => {
  const late: Record<string, Promise<string>> = {};
  const floats = mutation({
    async handler(ctx) {
      late.db = later(() => ctx.db.execute(sql`insert into ended values ('late')`));
      late.emit = later(() => ctx.emit(happened, {}));
      late.schedule = later(() => ctx.schedule(other, undefined, { delay: 0 }));
      late.run = later(() => ctx.run(count));
    },
  });
  await createRegistry({ modules: { m: { floats, happened, count, other } }, database: { adapter: drizzleAdapter(db) } }).as({}).run(floats);
  for (const [what, p] of Object.entries(late)) expect([what, await p]).toEqual([what, expect.stringMatching(ended)]);
  expect(await rows()).toEqual([]);
});

test("a query run inside the mutation, and a method taken off before the end, are refused too", async () => {
  let fromQuery: Promise<string> | undefined;
  let taken: Promise<string> | undefined;
  const reads = query({ async handler(ctx) { fromQuery = later(() => ctx.db.select().from(endedTable)); } });
  const writes = mutation({
    async handler(ctx) {
      await ctx.run(reads);
      const execute = ctx.db.execute; // off the handle, while it's live
      expect(ctx.db.execute).toBe(execute); // the same method each time
      taken = later(() => execute(sql`insert into ended values ('taken')`));
    },
  });
  await createRegistry({ modules: { m: { reads, writes } }, database: { adapter: drizzleAdapter(db) } }).as({}).run(writes);
  expect(await fromQuery!).toMatch(/was used after m\.reads returned/);
  expect(await taken!).toMatch(ended);
  expect(await rows()).toEqual([]);
});

test("a retry: what the first try left floating can't reach the second try's transaction", async () => {
  let attempt = 0;
  let stale: Promise<string> | undefined;
  const losesOnce = mutation({
    async handler(ctx) {
      attempt++;
      await ctx.db.execute(sql.raw(`insert into ended values ('try ${attempt}')`));
      if (attempt === 1) {
        stale = later(() => ctx.db.execute(sql`insert into ended values ('stale')`));
        await ctx.db.execute(sql`do $$ begin raise exception 'lost the race' using errcode = '40P01'; end $$`);
      }
      await new Promise((r) => setTimeout(r, 10)); // the second try is open when the first one's promise runs
    },
  });
  await createRegistry({ modules: { m: { losesOnce } }, database: { adapter: drizzleAdapter(db) } }).as({}).run(losesOnce);
  expect(attempt).toBe(2);
  expect(await stale!).toMatch(ended);
  expect(await rows()).toEqual(["try 2"]);
  await db.execute(sql`delete from ended`);
});
