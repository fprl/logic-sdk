import { describe, expect, test } from "bun:test";
// The registry: ids, guards, wrap and meta.
import { z } from "zod";

import { cloudflareQueue } from "../../src/cloudflare.ts";
import {
  describeModules,
  inProcess,
  init,
  type SqlDatabase,
  type Call,
  type Delivery,
  type AppError,
} from "../../src/index.ts";
import { databaseQueue, outbox } from "../../src/postgres.ts";
import { createTestRegistry } from "../../src/testing.ts";
import {
  createRegistry,
  add,
  deliveriesIn,
  error,
  event,
  items,
  listener,
  fn,
  regSetup,
  setup,
  type Scope,
} from "../support/app.ts";
import { memoryDatabase, type Store } from "../support/memory-db.ts";

test("registry: ids come from module keys", () => {
  const { registry } = setup();
  expect(registry.idOf(items.add)).toBe("items.add");
  expect(registry.definitions.listeners[0]?.id).toBe("log.onAdded");
});

test("wrap sees every call with depth", async () => {
  const calls: string[] = [];
  const { app } = setup({
    wrap: async (c: Call, next) => {
      calls.push(`${c.depth}:${c.kind}:${c.id}`);
      return next();
    },
  });

  await app.run(items.addTwo, { a: "a", b: "b" });
  expect(calls).toEqual([
    "0:fn:items.addTwo",
    "1:fn:items.add",
    "1:fn:items.add",
    "0:listener:log.onAdded",
    "0:listener:log.onAdded",
  ]);
});

test("guards: unregistered functions", async () => {
  const stray = fn({ handler: async () => 1 });
  const { app } = setup();
  await expect(app.run(stray)).rejects.toThrow(/isn't registered/);
});

test("wrap sees calls that fail validation or authorization (audit trails include denials)", async () => {
  const calls: string[] = [];
  const { d } = regSetup({
    wrap: async (c, next) => {
      try {
        return await next();
      } catch (e) {
        calls.push(`${c.id}:${(e as AppError).kind}`);
        throw e;
      }
    },
  });

  await expect(d.as({ actor: null, locale: "es" }).run(add, { name: "x" })).rejects.toThrow();
  // @ts-expect-error invalid on purpose
  await expect(d.as({ actor: "a", locale: "es" }).run(add, { name: 1 })).rejects.toThrow();
  expect(calls).toEqual(["items.add:forbidden", "items.add:invalid"]);
});

test("meta is set per function and listener, visible in wrap and the registry", async () => {
  const m = init<{ scope: Scope; db: Store; meta: { tags: string[] } }>();
  const happened = m.event({ payload: z.object({}) });
  const tagged = m.fn({
    meta: { tags: ["billing"] },
    async handler(ctx) {
      await ctx.emit(happened, {});
    },
  });

  const audit = m.listener({ event: () => happened, meta: { tags: ["audit"] }, async handler() {} });
  const seen: string[] = [];
  const r = m.createRegistry({
    modules: { billing: { happened, tagged, audit } },
    database: { adapter: memoryDatabase() },
    wrap: async (call, next) => {
      seen.push(`${call.kind}:${call.meta?.tags ?? "-"}`);
      return next();
    },
  });

  await r.as({ actor: "a", locale: "es" }).run(tagged);
  expect(seen).toEqual(["fn:billing", "listener:audit"]);
  expect(r.definitions.functions.find((f) => f.id === "billing.tagged")?.fn.meta).toEqual({ tags: ["billing"] });
});

test("ids: an explicit id is local to its module, and jobs store it", async () => {
  const happened = event({ id: "happened", payload: z.object({}) });
  const doIt = fn({
    id: "do",
    async handler(ctx) {
      await ctx.emit(happened, {});
    },
  });

  const ran: string[] = [];
  const send = listener({ id: "send", event: () => happened, handler: async () => void ran.push("send") });
  const jobs: Delivery[] = [];
  const r = createRegistry({
    modules: { notifications: { renamedEvent: happened, renamedFn: doIt, renamedListener: send } },
    database: { adapter: memoryDatabase() },
    jobs: {
      adapter: {
        async deliver(d, { run }) {
          jobs.push(...deliveriesIn(d));
          for (const j of d) await run(j);
        },
      },
      scope: { load: (_ctx, saved) => saved },
    },
  });

  expect(r.idOf(doIt)).toBe("notifications.do");
  expect(r.definitions.listeners.map((l) => [l.id, l.name])).toEqual([["notifications.send", "renamedListener"]]);
  await r.as({ actor: "a", locale: "es" }).run(doIt);
  expect(jobs.map((j) => [j.listener, j.envelope.name])).toEqual([["notifications.send", "notifications.happened"]]);
  expect(ran).toEqual(["send"]);
});

test("ids: a duplicate or a dotted id throws at createRegistry", () => {
  const a = fn({ handler: async () => 1 });
  const b = fn({ id: "a", handler: async () => 2 });
  expect(() => createRegistry({ modules: { m: { a, b } } })).toThrow(
    "m.a and m.b both have the id m.a. Ids must be unique",
  );

  const dotted = fn({ id: "other.a", handler: async () => 1 });
  expect(() => createRegistry({ modules: { m: { dotted } } })).toThrow(
    /m\.dotted has id "other\.a"\. Give the local name/,
  );
});

test("errors: an error can't take a code the library raises itself (notFound, forbidden, invalidInput)", () => {
  const notFound = error();
  expect(() => createRegistry({ modules: { m: { notFound } } })).toThrow(
    /m\.notFound would be m\.notFound, a code the library raises itself/,
  );

  const gone = error({ id: "forbidden" });
  expect(() => createRegistry({ modules: { m: { gone } } })).toThrow(/m\.gone would be m\.forbidden/);
  const missing = error({ kind: "not_found" });
  expect(createRegistry({ modules: { m: { missing } } }).definitions.errors.map((e) => e.id)).toEqual(["m.missing"]);
});

describe("workflow registry", () => {
  const { workflow, fn, error, createRegistry } = init<{ scope: object; db: object }>();
  const tx = {};
  const sql: SqlDatabase = {
    db: tx,
    transaction: (fn) => fn(tx),
    nest: () => sql,
    query: async () => {
      throw new Error("unexpected SQL");
    },
  };

  const database = { adapter: sql };
  const scope = { load: (_ctx: unknown, saved: object) => saved };
  const ask = workflow({
    id: "askOwner",
    async handler() {
      throw new Error("handler executed at startup");
    },
  });

  const defaultId = workflow({ async handler() {} });
  const modules = { approvals: { ask, defaultId, alias: ask } };
  const queue = cloudflareQueue({ async sendBatch() {} });

  test("discovers workflows separately, honoring explicit IDs and aliases without running handlers", () => {
    const expected = [
      { id: "approvals.askOwner", module: "approvals", name: "ask", workflow: ask },
      { id: "approvals.defaultId", module: "approvals", name: "defaultId", workflow: defaultId },
    ];

    const described = describeModules(modules);
    expect(described.functions).toEqual([]);
    expect(described.workflows).toEqual(expected);
    const registry = createRegistry({ modules, database, jobs: { adapter: databaseQueue(), scope } });
    expect(registry.definitions.workflows).toEqual(expected);
    expect(registry.idOf(ask)).toBe("approvals.askOwner");
  });

  test("shares the module ID namespace with functions", () => {
    const askOwner = fn({ async handler() {} });
    expect(() => describeModules({ approvals: { ask, askOwner } })).toThrow(/both have the id approvals.askOwner/);
  });

  test("refuses workflows with adapters that lack the capability", () => {
    for (const adapter of [inProcess(), queue]) {
      expect(() => createRegistry({ modules, database, jobs: { adapter, scope } })).toThrow(/workflows/i);
    }
  });

  test("a workflow capability still requires a SQL database with interactive transactions", () => {
    const adapter = { ...inProcess(), workflows: databaseQueue().workflows };
    const { query: _query, ...withoutSql } = sql;
    expect(() => createRegistry({ modules, database: { adapter: withoutSql }, jobs: { adapter, scope } })).toThrow(
      /SQL/,
    );
  });

  test("a workflow capability still requires jobs.scope.load", () => {
    const adapter = { ...inProcess(), workflows: databaseQueue().workflows };
    expect(() => createRegistry({ modules, database, jobs: { adapter } })).toThrow(/jobs\.scope\.load/);
  });

  test("workflow operators require SQL and a jobs adapter with the workflows capability", async () => {
    const adapter = { ...inProcess(), workflows: databaseQueue().workflows };
    const { query: _query, ...withoutSql } = sql;
    for (const registry of [
      createRegistry({ modules: {}, database }),
      createRegistry({ modules: {}, database: { adapter: withoutSql }, jobs: { adapter, scope } }),
    ]) {
      for (const operator of ["get", "cancel"] as const) {
        await expect(registry.workflows[operator]("approvals.askOwner", "x")).rejects.toThrow(
          /database\.adapter.*jobs\.adapter.*workflows/,
        );
      }
    }
  });

  test("the test adapter preserves workflow and queue capabilities for a queue-restricted registry", async () => {
    const adapter = { ...outbox(queue), queues: ["default", "urgent"] as const };
    const markable = { adapter: { ...sql, query: async () => [] } }; // `begin` creates a table for its markers
    const registry = createRegistry({ modules, database: markable, jobs: { adapter, scope, queues: ["urgent"] } });
    const t = createTestRegistry(registry);
    await t.begin();
    try {
      expect(t.registry.definitions.workflows).toEqual(registry.definitions.workflows);
    } finally {
      await t.rollback();
    }
  });

  test("reserves generated workflow error codes regardless of discovery order", () => {
    const differentInput = error();
    const reserved = { differentInput };
    for (const candidate of [
      { ...modules, "approvals.askOwner": reserved },
      { "approvals.askOwner": reserved, ...modules },
    ]) {
      expect(() => describeModules(candidate)).toThrow(/approvals\.askOwner\.differentInput.*code the library raises/);
    }
  });
});
