import { Database } from "bun:sqlite";
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle as bunSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as nodeSqlite } from "drizzle-orm/node-sqlite";
import { getTableConfig, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { z } from "zod";

import { workflowStore } from "../../src/adapters/stored-workflows.ts";
import {
  cronRunsTable,
  drizzleAdapter,
  jobsTable,
  workflowInboxTable,
  workflowRunsTable,
  workflowStepsTable,
  type DrizzleSqliteDatabase,
} from "../../src/drizzle/sqlite.ts";
import { init, type FailureInfo, type SqlDatabase } from "../../src/index.ts";
import * as sqlite from "../../src/sqlite.ts";
import { createTestRegistry } from "../../src/testing.ts";
import { jobsTableSuite } from "../conformance/jobs-table.suite.ts";
import { workflowCallersSuite } from "../conformance/workflow-callers.suite.ts";
import { workflowDeliverySuite } from "../conformance/workflow-delivery.suite.ts";
import { workflowInterpreterSuite } from "../conformance/workflow-interpreter.suite.ts";
import { workflowRaceSuite } from "../conformance/workflow-races.suite.ts";
import { sqliteConnections, sqliteWorkflowDatabase } from "../support/workflow-connections.ts";
import {
  at,
  define,
  dropSignals,
  noWork,
  scope,
  workflowApp,
  workflowDb,
  type WorkflowTarget,
} from "../support/workflows.ts";

setDefaultTimeout(30_000); // some wait for SQLite's 5 seconds on purpose

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const TABLES = `${sqlite.jobsSchema} CREATE TABLE seam_items (name text NOT NULL); CREATE TABLE items (name text NOT NULL); CREATE TABLE runs (id text NOT NULL);`;

/** A new file with the tables. */
function newFile() {
  const file = join(mkdtempSync(join(tmpdir(), "logic-sdk-sqlite-")), "app.db");
  const setup = new DatabaseSync(file);
  setup.exec(TABLES);
  setup.close();
  return file;
}

const sqliteTarget = { databaseQueue: sqlite.databaseQueue, outbox: sqlite.outbox, param: "?", past: "0" };

jobsTableSuite(
  "jobs table: Drizzle on bun:sqlite",
  {
    ...sqliteTarget,
    async open() {
      const file = newFile();
      return { database: drizzleAdapter(() => bunSqlite({ client: new Database(file) })), close: async () => {} };
    },
  },
  { probes: true },
);

jobsTableSuite(
  "jobs table: node:sqlite, no ORM",
  {
    ...sqliteTarget,
    async open() {
      const db = new DatabaseSync(newFile());
      // one call at a time is all this list needs: the isolation is the Drizzle adapter's, tested below
      async function transaction<T>(work: (tx: DatabaseSync) => Promise<T>) {
        db.exec("begin immediate");
        try {
          const out = await work(db);
          db.exec("commit");
          return out;
        } catch (e) {
          db.exec("rollback");
          throw e;
        }
      }

      const database: SqlDatabase<DatabaseSync, DatabaseSync> = {
        db: Object.assign(db, { transaction }),
        transaction,
        query: async (on, query, params) => on.prepare(query).all(...(params as string[])),
      };

      return { database, close: async () => db.close() };
    },
  },
  { probes: true },
);

jobsTableSuite(
  "jobs table: Drizzle on node:sqlite with a workflow registered",
  {
    ...sqliteTarget,
    open: sqliteWorkflowDatabase,
  },
  { withWorkflow: true },
);

const drivers = {
  "node:sqlite": (file: string) => nodeSqlite(file),
  "bun:sqlite": (file: string) => bunSqlite({ client: new Database(file) }),
};

for (const [driver, connect] of Object.entries(drivers)) {
  describe(`SQLite adapter on ${driver}`, () => {
    const items = sqliteTable("items", { name: text("name").notNull() });

    function setup() {
      const file = newFile();
      const open = () => connect(file);
      const admin = open();
      const database = drizzleAdapter(open);
      const define = init<{ scope: object; db: DrizzleSqliteDatabase<ReturnType<typeof open>> }>();
      const names = () =>
        admin
          .select()
          .from(items)
          .all()
          .map((row) => row.name)
          .sort();

      return { open, admin, database, names, ...define };
    }

    test("fn transactions support savepoints on the same connection", async () => {
      const { fn, createRegistry, database, names } = setup();
      const write = fn({
        async handler(ctx) {
          await ctx.db.transaction(async (tx) => {
            tx.insert(items).values({ name: "outer" }).run();
            await expect(
              tx.transaction(async (nested) => {
                expect(nested).toBe(tx);
                nested.insert(items).values({ name: "inner" }).run();
                throw new Error("rollback savepoint");
              }),
            ).rejects.toThrow("rollback savepoint");
          });
        },
      });

      await createRegistry({ modules: { x: { write } }, database: { adapter: database } })
        .as({})
        .run(write);

      expect(names()).toEqual(["outer"]);
    });

    test("fn database refuses writes outside a transaction", async () => {
      const { fn, createRegistry, database, names } = setup();
      const write = fn({
        async handler(ctx) {
          ctx.db.insert(items).values({ name: "outside" }).run();
        },
      });

      await expect(
        createRegistry({ modules: { x: { write } }, database: { adapter: database } })
          .as({})
          .run(write),
      ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/readonly|read-only/i) } });

      expect(names()).toEqual([]);
    });

    test("a write that arrives after its transaction ended is refused, and never joins the next one", async () => {
      const { fn, createRegistry, database, names } = setup();
      let late: Promise<unknown> | undefined;
      const fails = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            late = (async () => {
              await sleep(30);
              await tx.insert(items).values({ name: "late" });
            })();

            late.catch(() => {});
            await Promise.all([
              late,
              sleep(1).then(() => {
                throw new Error("no");
              }),
            ]);
          }),
      });

      const next = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            await tx.insert(items).values({ name: "next" });
            await sleep(80);
          }),
      });

      const app = createRegistry({ modules: { x: { fails, next } }, database: { adapter: database } }).as({});
      await expect(app.run(fails)).rejects.toThrow("no");
      await app.run(next);
      await expect(late!).rejects.toThrow();
      expect(names()).toEqual(["next"]);
    });

    if (driver === "node:sqlite") {
      test("50 at once, every fifth failing: each is all or nothing", async () => {
        const { fn, createRegistry, database, names } = setup();
        let n = 0;
        const add = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              const i = n++;
              await tx.insert(items).values({ name: `first ${i}` });
              await sleep(1);
              await tx.insert(items).values({ name: `second ${i}` });
              if (i % 5 === 0) throw new Error("no");
            }),
        });

        const app = createRegistry({ modules: { x: { add } }, database: { adapter: database } }).as({});
        const outcomes = await Promise.allSettled(Array.from({ length: 50 }, () => app.run(add)));
        expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(40);
        const kept = [...Array(50).keys()].filter((i) => i % 5);
        expect(names()).toEqual([...kept.map((i) => `first ${i}`), ...kept.map((i) => `second ${i}`)].sort());
      });
    }

    test("a read during a transaction doesn't wait, sees only what's committed, and can't write", async () => {
      const { fn, createRegistry, database } = setup();
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const add = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            await tx.insert(items).values({ name: "desk" });
            writing.resolve();
            await release.promise;
          }),
      });

      const count = fn({ handler: async (ctx) => (await ctx.db.select().from(items)).length });
      const sneaky = fn({
        handler: async (ctx) => ctx.db.all(sql`insert into items values ('sneaky') returning name`),
      });

      const app = createRegistry({ modules: { x: { add, count, sneaky } }, database: { adapter: database } }).as({});
      const adding = app.run(add);
      await writing.promise;
      expect(await app.run(count)).toBe(0); // answered while the transaction holds the lock
      await expect(app.run(sneaky)).rejects.toThrow();
      release.resolve();
      await adding;
      expect(await app.run(count)).toBe(1);
    });

    if (driver === "node:sqlite") {
      test("another connection holding the lock is waited for with the event loop free", async () => {
        const { fn, createRegistry, database, open, names } = setup();
        const other = open();
        other.run(sql`begin immediate`);
        setTimeout(() => other.run(sql`commit`), 300); // only fires if the wait isn't inside SQLite
        const add = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await tx.insert(items).values({ name: "waited" });
            }),
        });

        await createRegistry({ modules: { x: { add } }, database: { adapter: database } })
          .as({})
          .run(add);

        expect(names()).toEqual(["waited"]);
      });
    }

    test("a failure SQLite rolls back by itself is the error the caller gets", async () => {
      const { fn, createRegistry, database, admin, names } = setup();
      admin.run(
        sql`create trigger no_bad before insert on items when new.name = 'bad' begin select raise(rollback, 'bad name'); end`,
      );

      const add = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            await tx.insert(items).values({ name: "first" });
            await tx.insert(items).values({ name: "bad" });
          }),
      });

      const error: any = await createRegistry({ modules: { x: { add } }, database: { adapter: database } })
        .as({})
        .run(add)
        .catch((e) => e);

      expect(String(error.cause?.message ?? error.message)).toContain("bad name");
      expect(names()).toEqual([]);
    });

    test("the test registry: a failing transaction undoes its own writes, rollback undoes the test", async () => {
      const { fn, createRegistry, database, names } = setup();
      const add = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            await tx.insert(items).values({ name: "desk" });
          }),
      });

      const fails = fn({
        handler: (ctx) =>
          ctx.db.transaction(async (tx) => {
            await tx.insert(items).values({ name: "no" });
            throw new Error("no");
          }),
      });

      const list = fn({ handler: async (ctx) => (await ctx.db.select().from(items)).map((row) => row.name) });
      const t = createTestRegistry(
        createRegistry({ modules: { x: { add, fails, list } }, database: { adapter: database } }),
      );

      await t.begin();
      await t.as({}).run(add);
      await expect(t.as({}).run(fails)).rejects.toThrow("no");
      expect(await t.as({}).run(list)).toEqual(["desk"]);
      await t.rollback();
      expect(names()).toEqual([]);
    });

    if (driver === "node:sqlite") {
      test("the test registry drops jobs from a caught savepoint rollback", async () => {
        const { fn, event, listener, createRegistry, database } = setup();
        const changed = event({ payload: z.string() });
        const seen: string[] = [];
        const hear = listener({
          event: () => changed,
          async handler(_ctx, value) {
            seen.push(value);
          },
        });

        const remind = fn({ input: z.string(), async handler() {} });
        const book = fn({
          async handler(ctx) {
            await expect(
              ctx.db.transaction(async (tx) => {
                await ctx.emit(changed, "inner", { db: tx });
                await ctx.schedule(remind, "inner", { delay: 60_000, db: tx });
                throw new Error("rollback savepoint");
              }),
            ).rejects.toThrow("rollback savepoint");

            await ctx.db.transaction(async (tx) => {
              await ctx.emit(changed, "outer", { db: tx });
              await ctx.schedule(remind, "outer", { delay: 60_000, db: tx });
            });
          },
        });

        const t = createTestRegistry(
          createRegistry({
            modules: { x: { changed, hear, remind, book } },
            database: { adapter: database },
            jobs: { adapter: sqlite.databaseQueue(), scope: { load: (_ctx, saved) => saved } },
          }),
        );

        await t.begin();
        try {
          await t.as({}).run(book);
          expect(t.events.map(({ payload }) => payload)).toEqual(["outer"]);
          expect(seen).toEqual(["outer"]);
          expect(t.jobs.scheduled.map(({ input }) => input)).toEqual(["outer"]);
        } finally {
          await t.rollback();
        }
      });
    }

    test("what can't work is refused at startup: in memory, or the same connection twice", () => {
      expect(() => drizzleAdapter(() => connect(":memory:"))).toThrow(/on a disk/);
      const db = connect(newFile());
      expect(() => drizzleAdapter(() => db)).toThrow(/opens a new connection each time/);
    });
  });
}

test("a new Drizzle database over one client is the same connection: refused", () => {
  const client = new DatabaseSync(newFile());
  expect(() => drizzleAdapter(() => nodeSqlite({ client }))).toThrow(/opens a new connection each time/);
});

// concurrent: each test has its own file, and each waits seconds by design (sqlite.mdx), so together they take the longest one
describe.concurrent("SQLite: waiting for the writer", () => {
  function setup() {
    const file = newFile();
    const open = () => nodeSqlite(file);
    return {
      open,
      database: drizzleAdapter(open),
      ...init<{ scope: object; db: DrizzleSqliteDatabase<ReturnType<typeof open>> }>(),
    };
  }

  test("a line that moves is waited for, however long", async () => {
    const { fn, createRegistry, database } = setup();
    const slow = fn({
      handler: (ctx) =>
        ctx.db.transaction(async () => {
          await sleep(80);
        }),
    });

    const app = createRegistry({ modules: { x: { slow } }, database: { adapter: database } }).as({});
    await Promise.all(Array.from({ length: 75 }, () => app.run(slow))); // 6 seconds in all
  });

  test("another process's lock doesn't count against the transaction ahead", async () => {
    const { fn, createRegistry, database, open } = setup();
    const other = open();
    other.run(sql`begin immediate`);
    setTimeout(() => other.run(sql`commit`), 4000);
    const slow = fn({
      handler: (ctx) =>
        ctx.db.transaction(async () => {
          await sleep(1500);
        }),
    });

    const app = createRegistry({ modules: { x: { slow } }, database: { adapter: database } }).as({});
    await Promise.all([app.run(slow), app.run(slow)]); // the second waits 5.5 seconds, 1.5 of them for a transaction here
  });

  test("a transaction waiting for a call behind it fails after 5 seconds instead of hanging", async () => {
    const { fn, createRegistry, database } = setup();
    const inner = fn({ handler: (ctx) => ctx.db.transaction(async () => {}) });
    const outer = fn({
      handler: (ctx): Promise<void> =>
        ctx.db.transaction(async () => {
          await app.run(inner);
        }),
    });

    const app = createRegistry({ modules: { x: { inner, outer } }, database: { adapter: database } }).as({});
    await expect(app.run(outer)).rejects.toThrow(/Waited 5 seconds.*\{ db: tx \}/);
  });
});

describe("SQLite: processes on one file (Node)", () => {
  const script = fileURLToPath(new URL("../support/sqlite-process.ts", import.meta.url));
  const node = (...args: string[]) =>
    spawn("node", ["--experimental-strip-types", "--no-warnings", script, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });

  const finished = (...args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = node(...args);
      let out = "";
      let err = "";
      child.stdout.on("data", (data) => (out += data));
      child.stderr.on("data", (data) => (err += data));
      child.on("close", (code) => resolve({ code, out, err }));
    });

  test("six start together on a new file and commit 150; six sweep at once and each job runs once", async () => {
    const file = newFile();
    const together = (mode: string) => {
      const at = String(Date.now() + 1500);
      return Promise.all(Array.from({ length: 6 }, () => finished(mode, file, at)));
    };

    for (const { code, err } of await together("enqueue")) expect({ code, err }).toEqual({ code: 0, err: "" });

    const db = new DatabaseSync(file);
    expect(db.prepare("select count(*) as n from logic_jobs").get()).toMatchObject({ n: 150 });
    db.exec("update logic_jobs set available_at = 0");

    const sweeps = await together("sweep");
    for (const { code, err } of sweeps) expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(sweeps.reduce((sum, { out }) => sum + Number(out), 0)).toBe(150);
    expect(db.prepare("select count(*) as n, count(distinct id) as ids from runs").get()).toMatchObject({
      n: 150,
      ids: 150,
    });

    db.close();
  });

  test("killed mid-transaction: nothing persists, and the next one commits", async () => {
    const file = newFile();
    const child = node("die", file);
    await new Promise<void>((resolve) => child.stdout.once("data", () => resolve()));
    const closed = new Promise((resolve) => child.once("close", resolve));
    child.kill("SIGKILL");
    await closed;
    const open = () => nodeSqlite(file);
    const { fn, createRegistry } = init<{ scope: object; db: DrizzleSqliteDatabase<ReturnType<typeof open>> }>();
    const next = fn({
      handler: (ctx) =>
        ctx.db.transaction(async (tx) => {
          tx.run(sql`insert into items values ('next')`);
        }),
    });

    await createRegistry({ modules: { x: { next } }, database: { adapter: drizzleAdapter(open) } })
      .as({})
      .run(next);

    expect(open().all(sql`select name from items`)).toEqual([{ name: "next" }]);
  });
});

/** SQLite drops an expression's outer brackets. */
test("SQLite jobs and workflow DDL match the Drizzle tables", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(sqlite.jobsSchema + sqlite.workflowsSchema);
    for (const table of [jobsTable, cronRunsTable, workflowRunsTable, workflowStepsTable, workflowInboxTable]) {
      const { name, columns, indexes, primaryKeys } = getTableConfig(table);
      const primary = primaryKeys[0]?.columns ?? columns.filter((c) => c.primary);
      const actual = db.prepare(`pragma table_info(${name})`).all();
      expect(
        actual.map((c) => ({
          name: c.name,
          type: c.type,
          required: c.notnull,
          defaulted: c.dflt_value !== null,
          pk: c.pk,
        })),
      ).toEqual(
        columns.map((c) => ({
          name: c.name,
          type: c.getSQLType().toUpperCase(),
          required: Number(c.notNull),
          defaulted: c.default !== undefined,
          pk: primary.findIndex((key) => key.name === c.name) + 1,
        })),
      );

      const named = db
        .prepare(`pragma index_list(${name})`)
        .all()
        .filter((index) => index.origin === "c");

      expect(
        named
          .map((index) => ({
            name: index.name,
            unique: index.unique,
            partial: index.partial,
            columns: db
              .prepare("select name from pragma_index_info(?) order by seqno")
              .all(String(index.name))
              .map((c) => c.name),
          }))
          .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      ).toEqual(
        indexes
          .map(({ config }) => ({
            name: config.name,
            unique: Number(config.unique),
            partial: Number(Boolean(config.where)),
            columns: config.columns.map((c) => ("name" in c ? c.name : null)),
          }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
    }
  } finally {
    db.close();
  }
});

const workflowTarget: WorkflowTarget = { dialect: "sqlite", ...sqliteTarget, open: sqliteWorkflowDatabase };
workflowCallersSuite("SQLite workflow callers", workflowTarget);
workflowInterpreterSuite("SQLite workflow interpreter", workflowTarget);
workflowDeliverySuite("SQLite workflow delivery", workflowTarget);
workflowRaceSuite("SQLite workflow races on separate file connections", workflowTarget, sqliteConnections);

test("a new receipt cannot settle the prior reservation or bypass the unresolved step", async () => {
  const { database, close } = await sqliteWorkflowDatabase();
  const store = workflowStore(database, sqlite.databaseQueue({ lease: 1_000 }).workflows);
  const run = <T>(work: (tx: unknown) => Promise<T>) => database.transaction(work);
  const key = { workflow: "app.wf", runId: "x" };
  const reserved = { fn: "app.charge", step: "charge#1", inputHash: null, maxAttempts: 1 } as const;
  const charge = { ...reserved, reservationAttempt: 1 };
  const write = { ...reserved, reservationAttempt: 1, fn: "app.write", step: "write#1" } as const;
  const now = () => 0;
  const later = () => 1000;
  try {
    await run((tx) => store.start(tx, key, { input: null, scope: "{}", depth: 1 }, now));
    const owner = await run((tx) => store.claim(tx, key, now));
    if (!owner) throw new Error("The first claim failed");
    expect(await run((tx) => store.reserve(tx, owner, reserved, now))).toMatchObject({ attempt: 1 });
    expect(
      await run((tx) =>
        store.recordStep(tx, owner, { ...charge, reservationAttempt: 0 }, { result: "wrong attempt" }, now, {
          misuse: false,
        }),
      ),
    ).toBe("rejected");

    const next = await run((tx) => store.claim(tx, key, later));
    if (!next) throw new Error("The takeover failed");
    expect(await run((tx) => store.recordStep(tx, next, charge, { result: "forged" }, later, { misuse: false }))).toBe(
      "rejected",
    );

    expect(
      await run((tx) => store.recordStep(tx, next, write, { result: "unrelated" }, later, { misuse: false })),
    ).toBe("rejected");

    expect(await run((tx) => store.reserve(tx, next, { ...reserved, step: "other#1" }, later))).toBe("rejected");
    expect(await run((tx) => store.reserve(tx, next, reserved, later, 1))).toBe("rejected");
    expect(await workflowDb(database, "sqlite").query("select status,attempts from logic_workflow_steps")).toEqual([
      { status: "in_flight", attempts: 1 },
    ]);
  } finally {
    await close();
  }
});

test("a registry without workflows sweeps a jobs-only schema", async () => {
  const file = newFile();
  const registry = init<{ scope: object; db: object }>().createRegistry({
    modules: {},
    database: { adapter: drizzleAdapter(() => nodeSqlite(file)) },
    jobs: { adapter: sqlite.databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  expect(await registry.jobs.sweep()).toEqual(noWork);
});

test("a run with missing code waits for the newer registry without entering failed jobs storage", async () => {
  const { database, close } = await sqliteWorkflowDatabase();
  const { query, jobRows } = workflowDb(database, "sqlite");
  const askOwner = define.workflow({
    async handler() {
      return "approved";
    },
  });

  const start = define.fn({
    async handler(ctx) {
      await ctx.start(askOwner, undefined, { runId: "x" });
    },
  });

  const other = define.workflow({ async handler() {} });
  const errors: { error: unknown; info: FailureInfo }[] = [];
  const adapter = () => sqlite.outbox(dropSignals(), { lease: 60_000, backoff: (n) => n - 1 });
  const newer = workflowApp(database, adapter(), { approvals: { askOwner, start } });
  const older = workflowApp(
    database,
    adapter(),
    { approvals: { other } },
    {
      onError(error, info) {
        errors.push({ error, info });
      },
    },
  );

  try {
    await newer.as(scope).run(start);
    expect(await older.jobs.sweep({ limit: 2 })).toEqual({ ...noWork, retrying: 1 });
    expect(errors).toEqual([
      {
        error: expect.objectContaining({ message: expect.stringContaining("isn't a registered workflow") }),
        info: { source: "approvals.askOwner", workflow: "approvals.askOwner", runId: "x", outcome: "retry" },
      },
    ]);

    expect(await newer.jobs.sweep()).toEqual(noWork);
    expect(await jobRows()).toEqual([]);
    await query("update logic_workflow_runs set available_at = ?", [+at(0)]);
    expect(await newer.jobs.sweep()).toEqual({ ...noWork, done: 1 });
    expect(await newer.workflows.get(askOwner, "x")).toMatchObject({ status: "done", output: "approved" });
  } finally {
    await close();
  }
});
