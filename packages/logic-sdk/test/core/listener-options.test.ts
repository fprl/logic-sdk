import { expect, test } from "bun:test";
// A listener's key, unique and timeout, as the core runs them (inProcess() and any adapter). The jobs table's side runs
// in conformance/jobs-table.suite.ts on every database.
import { z } from "zod";

import { init, type FailureInfo, type Job } from "../../src/index.ts";
import { memoryDatabase, type Store } from "../support/memory-db.ts";

const { fn, event, listener, createRegistry } = init<{ scope: { who: string }; db: Store }>();

/** Resolves once `ready()` holds: for a job that's started in another request. */
async function until(ready: () => boolean) {
  for (let i = 0; i < 200 && !ready(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(ready()).toBe(true);
}

/** A promise a test opens by hand: a job that's still running. */
function gate() {
  let open!: () => void;
  const closed = new Promise<void>((resolve) => (open = resolve));
  return { closed, open };
}

const said = event({ payload: z.object({ conversation: z.string(), text: z.string() }) });
const say = fn({
  input: said.payload,
  handler: async (ctx, message) =>
    ctx.db.transaction(async (tx) => {
      await ctx.emit(said, message, { db: tx });
    }),
});

test("key: jobs with the same key run one at a time, in order; another key doesn't wait", async () => {
  const ran: string[] = [];
  const hi = gate();
  const reply = listener({
    event: () => said,
    key: (m) => m.conversation,
    async handler(_ctx, { text }) {
      ran.push(`start ${text}`);
      if (text === "hi") await hi.closed;

      ran.push(`end ${text}`);
    },
  });

  const app = createRegistry({ modules: { chat: { said, say, reply } }, database: { adapter: memoryDatabase() } }).as({
    who: "ana",
  });

  const first = app.run(say, { conversation: "c1", text: "hi" });
  await until(() => ran.includes("start hi"));
  const second = app.run(say, { conversation: "c1", text: "there" }); // committed: its job waits for "hi"
  await app.run(say, { conversation: "c2", text: "yo" });
  expect(ran).toEqual(["start hi", "start yo", "end yo"]);
  hi.open();
  await Promise.all([first, second]);
  expect(ran).toEqual(["start hi", "start yo", "end yo", "end hi", "start there", "end there"]);
});

test("key: an expired child signal does not start delivery before its listener ends", async () => {
  const seen: string[] = [];
  const child = fn({
    async handler(ctx) {
      await ctx.emit(said, { conversation: "child-signal", text: "second" });
      await new Promise<void>((resolve) => ctx.signal!.addEventListener("abort", () => resolve(), { once: true }));
    },
  });

  const reply = listener({
    event: () => said,
    key: (m) => m.conversation,
    async handler(ctx, { text }) {
      if (text === "first") await ctx.run(child, undefined, { signal: AbortSignal.timeout(25) });

      seen.push(text);
    },
  });

  const app = createRegistry({
    modules: { chat: { said, say, reply, child } },
    database: { adapter: memoryDatabase() },
  }).as({ who: "ana" });

  await app.run(say, { conversation: "child-signal", text: "first" });
  expect(seen).toEqual(["first", "second"]);
}, 500);

test("key: refused at startup by an adapter that can't run jobs in order", () => {
  const reply = listener({ event: () => said, key: (m) => m.conversation, async handler() {} });
  const queue = { name: "aQueue()", async deliver() {} };
  expect(() =>
    createRegistry({
      modules: { chat: { said, say, reply } },
      database: { adapter: memoryDatabase() },
      jobs: { adapter: queue, scope: { load: (_ctx, s) => s } },
    }),
  ).toThrow("[logic-sdk] chat.reply has a key, but your jobs adapter, aQueue(), can't run jobs one at a time by key.");
});

test("key and unique on one listener are refused: key runs every job in order, unique drops some", () => {
  expect(() =>
    listener({ event: () => said, key: (m) => m.conversation, unique: (m) => m.text, async handler() {} }),
  ).toThrow(
    "[logic-sdk] a listener takes key or unique, not both: key runs every job in order, unique drops the ones waiting.",
  );
});

test("key and unique values are checked when emitted: a throw or an empty one fails the call", async () => {
  const reply = listener({ event: () => said, key: (m) => m.text, async handler() {} });
  const count = listener({
    event: () => said,
    unique: (m) => {
      if (m.text === "boom") throw new Error("no value");

      return m.conversation;
    },
    async handler() {},
  });

  const app = createRegistry({
    modules: { chat: { said, say, reply, count } },
    database: { adapter: memoryDatabase() },
  }).as({ who: "ana" });

  await expect(app.run(say, { conversation: "c1", text: "" })).rejects.toThrow(
    'chat.reply\'s key must return a non-empty string (got "") on chat.said.',
  );

  await expect(app.run(say, { conversation: "c1", text: "boom" })).rejects.toThrow(
    "chat.count's unique threw on chat.said: no value",
  );
});

const changed = event({ payload: z.object({ product: z.string() }) });
const restock = fn({
  input: z.object({ products: z.array(z.string()) }),
  async handler(ctx, { products }) {
    await ctx.db.transaction(async (tx) => {
      for (const product of products) await ctx.emit(changed, { product }, { db: tx });
    });
  },
});

test("unique: within one commit, the first job per value is kept and the rest dropped", async () => {
  const jobs: Job[] = [];
  const reindex = listener({ event: () => changed, unique: (p) => p.product, async handler() {} });
  const app = createRegistry({
    modules: { shop: { changed, restock, reindex } },
    database: { adapter: memoryDatabase() },
    jobs: {
      adapter: {
        replaces: true,
        async deliver(batch) {
          jobs.push(...batch);
        },
      },
      scope: { load: (_ctx, s) => s },
    },
  }).as({ who: "ana" });

  await app.run(restock, { products: ["p1", "p2", "p1", "p1"] });
  expect(jobs.map((j) => j.kind === "delivery" && [j.envelope.payload, j.unique])).toEqual([
    [{ product: "p1" }, "shop.reindex@p1"],
    [{ product: "p2" }, "shop.reindex@p2"],
  ]);
});

test("unique: refused at startup by an adapter that holds jobs but can't drop one it has", () => {
  const reindex = listener({ event: () => changed, unique: (p) => p.product, async handler() {} });
  const queue = { name: "aQueue()", holds: true as const, async deliver() {} };
  expect(() =>
    createRegistry({
      modules: { shop: { changed, restock, reindex } },
      database: { adapter: memoryDatabase() },
      jobs: { adapter: queue, scope: { load: (_ctx, s) => s } },
    }),
  ).toThrow("[logic-sdk] shop.reindex is unique, but your jobs adapter, aQueue(), can't drop a job it already has.");
});

test("timeout: the try is stopped, ctx.signal aborts and no new ctx.run starts; with tries left it's retried", async () => {
  const seen: string[] = [];
  const failures: FailureInfo[] = [];
  const note = fn({
    async handler() {
      seen.push("note ran");
    },
  });

  const slow = listener({
    event: () => said,
    attempts: 2,
    timeout: 50,
    async handler(ctx) {
      await new Promise((resolve) => ctx.signal?.addEventListener("abort", resolve));
      seen.push(`aborted: ${ctx.signal?.aborted}`);
      await ctx.run(note).catch((e: Error) => seen.push(e.message));
    },
  });

  const queued: Job[] = [];
  const registry = createRegistry({
    modules: { chat: { said, say, slow, note } },
    database: { adapter: memoryDatabase() },
    jobs: {
      adapter: {
        retries: true,
        async deliver(jobs) {
          queued.push(...jobs);
        },
      },
      scope: { load: (_ctx, s) => s },
    },
    onError: (_e, info) => void failures.push(info),
  });

  await registry.as({ who: "ana" }).run(say, { conversation: "c1", text: "hi" });
  const [job] = queued;

  const why = "[logic-sdk] chat.slow ran past its timeout of 50 milliseconds, so this try was stopped.";
  await expect(registry.jobs.run(job!, { attempt: 1 })).rejects.toThrow(why); // a try is left: retry
  await until(() => seen.length === 2);
  expect(seen).toEqual(["aborted: true", why]);
  expect(await registry.jobs.run(job!, { attempt: 2 })).toBe("failed"); // the last try
  expect(failures.map((f) => [f.source, f.outcome])).toEqual([
    ["chat.slow", "retry"],
    ["chat.slow", "failed"],
  ]);
});

test("timeout: what a stopped try still commits is delivered, not lost with the try", async () => {
  const seen: string[] = [];
  const late = gate();
  const noted = event({ payload: z.object({ text: z.string() }) });
  const note = fn({
    handler: async (ctx) =>
      ctx.db.transaction(async (tx) => {
        await ctx.emit(noted, { text: "late" }, { db: tx });
        await late.closed;
      }),
  });

  const slow = listener({
    event: () => said,
    timeout: 50,
    async handler(ctx) {
      await ctx.run(note);
    },
  });

  const echo = listener({
    event: () => noted,
    async handler(_ctx, { text }) {
      seen.push(text);
    },
  });

  const app = createRegistry({
    modules: { chat: { said, say, slow, note, noted, echo } },
    database: { adapter: memoryDatabase() },
    onError: () => {},
  }).as({ who: "ana" });

  await app.run(say, { conversation: "c1", text: "hi" }); // the try is stopped while note runs
  late.open(); // note commits after the timeout
  await until(() => seen.length === 1);
  expect(seen).toEqual(["late"]);
});

test("timeout: a child cannot schedule after the timeout, and its retry can", async () => {
  const late = gate();
  const finished = gate();
  const queued: Job[] = [];
  const database = memoryDatabase();
  const note = fn({ async handler() {} });
  const child = fn({
    input: z.number(),
    handler: (ctx, attempt) =>
      ctx.db.transaction(async (tx) => {
        tx.rows.notes = [attempt];
        if (attempt === 1) await late.closed;

        try {
          await ctx.schedule(note, undefined, { delay: 0, db: tx });
        } finally {
          finished.open();
        }
      }),
  });

  const slow = listener({
    event: () => said,
    timeout: 50,
    attempts: 2,
    async handler(ctx) {
      await ctx.run(child, ctx.event.attempt, { signal: new AbortController().signal });
    },
  });

  const registry = createRegistry({
    modules: { chat: { said, say, slow, note, child } },
    database: { adapter: database },
    jobs: {
      adapter: {
        retries: true,
        async deliver(jobs) {
          queued.push(...jobs);
        },
      },
      scope: { load: (_ctx, s) => s },
    },
    onError: () => {},
  });

  await registry.as({ who: "ana" }).run(say, { conversation: "c1", text: "hi" });
  const job = queued.shift()!;
  await expect(registry.jobs.run(job, { attempt: 1 })).rejects.toThrow("timeout");
  late.open();
  await finished.closed;
  await Bun.sleep(10);
  expect(queued).toEqual([]);
  expect(database.store.rows.notes).toBeUndefined();
  expect(await registry.jobs.run(job, { attempt: 2 })).toBe("done");
  expect(queued.map((job) => job.kind)).toEqual(["call"]);
  expect(database.store.rows.notes).toEqual([2]);
});

test("scope: the listener runs as it, saved through store and rebuilt by load, after the emitter is gone; other listeners keep the emitter's", async () => {
  type Scope = { who: string; org: string };
  const s = init<{ scope: Scope; db: Store }>();
  const woken = s.event({ payload: z.object({ org: z.string() }) });
  const wake = s.fn({
    input: woken.payload,
    async handler(ctx, p) {
      await ctx.emit(woken, p);
    },
  });

  const seen: string[] = [];
  const asOrg = s.listener({
    event: () => woken,
    scope: (p) => ({ who: "system", org: p.org }),
    async handler(ctx) {
      seen.push(`asOrg: ${ctx.scope.who} ${ctx.scope.org}`);
    },
  });

  const asEmitter = s.listener({
    event: () => woken,
    async handler(ctx) {
      seen.push(`asEmitter: ${ctx.scope.who}`);
    },
  });

  const stored: object[] = [];
  const outcomes: string[] = [];
  const registry = s.createRegistry({
    modules: { x: { woken, wake, asOrg, asEmitter } },
    database: { adapter: memoryDatabase() },
    onError: () => {},
    jobs: {
      adapter: {
        async deliver(jobs, { run }) {
          for (const j of jobs) {
            if (j.kind === "delivery") stored.push(j.scope ?? j.envelope.scope);

            outcomes.push(await run(j));
          }
        },
      },
      scope: {
        store: (scope) => ({ who: scope.who, org: scope.org }),
        load: async (_ctx, saved) => (saved.who === "gone" ? null : saved), // the member left the org
      },
    },
  });

  await registry.as({ who: "gone", org: "o1" }).run(wake, { org: "o1" });
  expect(stored).toEqual([
    { who: "system", org: "o1" },
    { who: "gone", org: "o1" },
  ]);

  expect(outcomes).toEqual(["done", "discarded"]);
  expect(seen).toEqual(["asOrg: system o1"]);
});

test("scope: checked when emitted, like key: a throw fails the call, naming the listener", async () => {
  const s = init<{ scope: { who: string }; db: Store }>();
  const woken = s.event({ payload: z.object({ org: z.string() }) });
  const wake = s.fn({
    input: woken.payload,
    async handler(ctx, p) {
      await ctx.emit(woken, p);
    },
  });

  const throws = s.listener({
    event: () => woken,
    scope: () => {
      throw new Error("no org");
    },
    async handler() {},
  });

  const app = (listener: object) =>
    s
      .createRegistry({ modules: { x: { woken, wake, listener } }, database: { adapter: memoryDatabase() } })
      .as({ who: "ana" });

  await expect(app(throws).run(wake, { org: "o1" })).rejects.toThrow(
    "[logic-sdk] x.listener's scope threw on x.woken: no org",
  );
});
