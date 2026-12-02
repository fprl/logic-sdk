// node-postgres gives a transaction's client back to the pool and lets its handle go on using it: a late statement runs
// on whatever that connection does next, here the next request's transaction. The core refuses it first.
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { expect, test } from "bun:test";
import { drizzleAdapter, type DrizzleDb } from "../../src/drizzle/pg.ts";
import { init } from "../../src/index.ts";

const url = process.env.DATABASE_URL ?? "";

test.skipIf(!url)("node-postgres: a late write from a finished mutation can't land in the next request's transaction", async () => {
  const pool = new pg.Pool({ connectionString: url, max: 1 }); // one connection: the next request gets the same one
  const db = drizzle({ client: pool });
  await db.execute(sql`drop table if exists ended_pg`);
  await db.execute(sql`create table ended_pg (v text)`);
  try {
    const { mutation, createRegistry } = init<{ scope: object; db: DrizzleDb<typeof db> }>();
    let late: Promise<string> | undefined;
    const first = mutation({
      async handler(ctx) {
        late = new Promise((r) => setTimeout(r, 5)).then(() => ctx.db.execute(sql`insert into ended_pg values ('late')`))
          .then(() => "ran", (e: Error) => e.message);
      },
    });
    const second = mutation({
      async handler(ctx) {
        await ctx.db.execute(sql`insert into ended_pg values ('second')`);
        await new Promise((r) => setTimeout(r, 20)); // open while the first one's promise runs
      },
    });
    const app = createRegistry({ modules: { m: { first, second } }, database: { adapter: drizzleAdapter(db) } }).as({});
    await app.run(first);
    await app.run(second);
    expect(await late!).toMatch(/was used after m\.first returned, when its transaction had ended/);
    expect((await pool.query("select v from ended_pg")).rows).toEqual([{ v: "second" }]);
  } finally {
    await db.execute(sql`drop table ended_pg`);
    await pool.end();
  }
});
