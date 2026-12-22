import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { z } from "zod";

import { databaseQueue, drizzleAdapter, jobsSchema, jobsTable, type DrizzlePgDatabase } from "../../src/drizzle/pg.ts";
import { init, type Delivery, type Runner } from "../../src/index.ts";
import { postgresConnections } from "../support/workflow-connections.ts";

// PGlite runs one connection at a time, so only real Postgres can show two sweepers racing (CI sets DATABASE_URL).
const url = process.env.DATABASE_URL ?? "";

if (url) {
  test("sweepers on separate connections at once: every job runs exactly once", async () => {
    // a schema of its own, so whatever database DATABASE_URL names keeps its own logic_jobs
    const schema = `logic_sdk_test_${crypto.randomUUID().replaceAll("-", "")}`;
    const admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE SCHEMA ${schema}`);
    const client = postgres(url, {
      max: 10,
      onnotice: () => {},
      connection: {
        search_path: schema,
        // plans that run a claim's subquery once per row, where `id IN (... LIMIT 1 ...)` claims many rows and runs one
        enable_hashjoin: "off",
        enable_mergejoin: "off",
        enable_hashagg: "off",
        enable_sort: "off",
        enable_material: "off",
      },
    });

    try {
      const db = drizzle({ client });
      const database = drizzleAdapter(db);
      await client.unsafe(jobsSchema);

      const { event, listener, createRegistry } = init<{ scope: object; db: DrizzlePgDatabase }>();
      const happened = event({ payload: z.object({ n: z.number() }) });
      const runs = new Map<number, number>();
      const count = listener({
        event: () => happened,
        async handler(_ctx, { n }) {
          runs.set(n, (runs.get(n) ?? 0) + 1);
          await new Promise((r) => setTimeout(r, 5)); // hold the row a little, so sweepers overlap
        },
      });

      const registry = createRegistry({
        modules: { x: { happened, count } },
        database: { adapter: database },
        jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
      });

      const jobs = Array.from({ length: 60 }, (_, n) => {
        const envelope = {
          id: `e${n}`,
          name: "x.happened",
          payload: { n },
          scope: {},
          occurredAt: new Date().toISOString(),
          depth: 1,
        };

        return {
          id: `x.count@e${n}`,
          job: { kind: "delivery" as const, id: `x.count@e${n}`, listener: "x.count", envelope, attempts: 1 },
        };
      });

      await db.insert(jobsTable).values(jobs); // due now, unclaimed
      await db.execute(sql`ANALYZE logic_jobs`);

      const results = await Promise.all(Array.from({ length: 6 }, () => registry.jobs.sweep()));

      expect(results.reduce((sum, r) => sum + r.done, 0)).toBe(60);
      expect(runs.size).toBe(60);
      expect([...runs.values()].every((n) => n === 1)).toBe(true);
    } finally {
      await client.end();
      await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  });
}

if (url) {
  test("overlapping first claims of one key run only one job at a time", async () => {
    const connections = await postgresConnections(url);
    const a = connections.connect();
    const b = connections.connect();
    const observer = connections.connect();
    const job = (id: string): Delivery => ({
      kind: "delivery",
      id,
      listener: "x.count",
      attempts: 1,
      key: "x.count@same",
      envelope: { id, name: "x.happened", payload: { id }, scope: {}, occurredAt: new Date().toISOString(), depth: 1 },
    });

    const first = job("A");
    const second = job("B");
    const adapterA = databaseQueue();
    const adapterB = databaseQueue();
    const insertedA = Promise.withResolvers<void>();
    const commitA = Promise.withResolvers<void>();
    const claimedB = Promise.withResolvers<void>();
    const commitB = Promise.withResolvers<void>();
    const runningA = Promise.withResolvers<void>();
    const runningB = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const runs: string[] = [];
    const errors: unknown[] = [];
    const pending: Promise<unknown>[] = [];
    const runner: Runner = {
      async run(job) {
        runs.push(job.id);
        (job.id === "A" ? runningA : runningB).resolve();
        await finish.promise;
        return "done";
      },
      report(error) {
        errors.push(error);
      },
    };

    const workers = { takes: () => false, wake() {} };
    adapterA.connect!({ sql: a.database, workers });
    adapterB.connect!({
      sql: {
        ...b.database,
        async query(on, statement, params) {
          if (params[2] === second.id && statement.includes("SET attempts = 1")) {
            return b.database.transaction(async (tx) => {
              const rows = await b.database.query(tx, statement, params);
              claimedB.resolve();
              await commitB.promise;
              return rows;
            });
          }

          return b.database.query(on, statement, params);
        },
      },
      workers,
    });

    try {
      const [backend] = await a.database.query(a.database.db, "select pg_backend_pid() as pid", []);
      const insertingA = a.database.transaction(async (tx) => {
        await adapterA.enqueue!(tx, [first]);
        insertedA.resolve();
        await commitA.promise;
      });

      pending.push(insertingA);
      await Promise.race([insertedA.promise, insertingA]);

      await b.database.transaction((tx) => adapterB.enqueue!(tx, [second]));
      const deliveringB = adapterB.deliver([second], runner);
      pending.push(deliveringB);
      await Promise.race([claimedB.promise, deliveringB]);

      commitA.resolve();
      await insertingA;
      const deliveringA = adapterA.deliver([first], runner);
      pending.push(deliveringA);
      // A must attempt its claim while B's is still uncommitted. Without the index A can already run.
      let blocked = false;
      for (let i = 0; i < 1000 && !runs.includes("A"); i++) {
        const [row] = await observer.database.query(
          observer.database.db,
          "select cardinality(pg_blocking_pids($1)) as count",
          [backend!.pid],
        );

        if (Number(row?.count) > 0) {
          blocked = true;
          break;
        }

        await Bun.sleep(1);
      }

      expect(blocked || runs.includes("A")).toBe(true);
      commitB.resolve();
      await Promise.race([runningB.promise, deliveringB]);
      await Promise.race([runningA.promise, deliveringA]);
      expect(runs).toEqual(["B"]);
      expect(errors).toEqual([]);

      finish.resolve();
      await Promise.all([deliveringA, deliveringB]);
      expect(runs).toEqual(["B", "A"]);
      expect(await observer.database.query(observer.database.db, "select id from logic_jobs", [])).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      commitA.resolve();
      commitB.resolve();
      finish.resolve();
      await Promise.allSettled(pending);
      await Promise.all([a.close(), b.close(), observer.close()]);
      await connections.close();
    }
  }, 20_000);
}
