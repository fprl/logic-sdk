import { Database } from "bun:sqlite";
import { defineRelations, eq } from "drizzle-orm";
import { drizzle as bunSqlite } from "drizzle-orm/bun-sqlite";
import { drizzle as nodePostgres, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { integer, pgTable } from "drizzle-orm/pg-core";
import { drizzle as pglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as postgresJs, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { z } from "zod";

// Compile-only: proves inference is real (an `any` would make the @ts-expect-error lines fail as unused).
import { toAITool, type AIMeta } from "../../src/ai.ts";
import { databaseQueue, drizzleAdapter, jobsTable, outbox, type DrizzlePgDatabase } from "../../src/drizzle/pg.ts";
import * as sqlite from "../../src/drizzle/sqlite.ts";
import {
  inProcess,
  init,
  type AppErrorOf,
  type Caller,
  type CallerLike,
  type CallerOf,
  type Ctx as SdkCtx,
  type EventOf,
  type Fn,
  type Input,
  type JobsAdapter,
  type Output,
  type SqlDatabase,
  type WorkflowJob,
  type WorkflowCtx,
  type WorkflowDef,
  type WorkflowRun,
  type WorkflowRunStatus,
  type Workflows,
} from "../../src/index.ts";
import type { ORPCContext } from "../../src/orpc.ts";
import { memoryDatabase, type Store } from "../support/memory-db.ts";

type Scope = { actor: string | null; tenant: string };
type Signed = Scope & { actor: string };
const {
  fn,
  event,
  listener,
  cron,
  error,
  workflow,
  createRegistry: create,
} = init<{ scope: Scope; db: Store; services: { mail: (to: string) => void } }>();

const anyone = () => true;
const signed = (s: Scope): s is Signed => s.actor !== null;

const ev = event({ payload: z.object({ id: z.string() }) });
const getOne = fn({
  input: z.object({ id: z.string() }),
  handler: async (ctx, { id }) => {
    const s: Scope = ctx.scope;
    return { id, n: 1 };
  },
});

const write = fn({
  input: z.object({ id: z.string() }),
  output: z.object({ ok: z.literal(true) }),
  handler: async (ctx, { id }) => {
    const { run, emit } = ctx;
    const r = await run(getOne, { id });
    const n: number = r.n;
    await emit(ev, { id });
    // @ts-expect-error payload must match the event schema
    await emit(ev, { nope: 1 });
    return { ok: true as const };
  },
});

const act = fn({
  input: z.object({ id: z.string() }),
  handler: async ({ run, services }, { id }) => {
    services.mail(id);
    const out = await run(write, { id });
    const ok: true = out.ok;
    return ok;
  },
});

const onEv = listener({
  event: () => ev,
  handler: async ({ event, services }, payload) => {
    const id: string = payload.id;
    const name: string = event.name;
    services.mail(id + name);
  },
});

const registry = create({
  modules: { c: { ev, getOne, write, act, onEv } },
  database: { adapter: memoryDatabase() },
  services: { mail: () => {} },
});

// @ts-expect-error services are typed from init
create({ modules: {}, services: { nope: 1 } });
const app = registry.as({ actor: "a", tenant: "t" });
async function check() {
  const r = await app.run(getOne, { id: "x" });
  const n: number = r.n;
  // @ts-expect-error unknown field
  r.nope;
  // @ts-expect-error wrong input
  await app.run(getOne, { id: 1 });
  const w = await app.run(write, { id: "x" });
  const t: true = w.ok;
  // @ts-expect-error scope fields are typed
  app.run(getOne, { id: "x" }, { scope: { nope: 1 } });
  // @ts-expect-error a run's scope is whole: a patch could build a scope that's none of your variants
  app.run(getOne, { id: "x" }, { scope: { actor: "b" } });
  app.run(getOne, { id: "x" }, { scope: { actor: "b", tenant: "t" } });
  // @ts-expect-error scope must be complete
  registry.as({ actor: "a" });
  void n;
  void t;
}

void check;

// review #8: type holes
// @ts-expect-error services are required when the config declares them
create({ modules: {}, database: memoryDatabase() });
// @ts-expect-error a database is required when the config declares db
create({ modules: {}, services: { mail: () => {} } });

// policies: imported functions; guards narrow the scope
fn({ input: z.object({}), authorize: signed, output: z.number(), handler: async ({ scope }) => scope.actor.length });
// internal functions may have a policy too, and it narrows
fn({ input: z.object({}), authorize: signed, handler: async ({ scope }) => scope.actor.length });
fn({
  input: z.object({}),
  authorize: anyone,
  output: z.void(),
  handler: async ({ scope }) => {
    // @ts-expect-error a non-guard policy doesn't narrow
    scope.actor.length;
  },
});

// @ts-expect-error policies are sync
fn({ input: z.object({}), authorize: async (s: Scope) => s.actor !== null, handler: async () => 1 });
fn({
  input: z.object({ id: z.string() }),
  // @ts-expect-error policies read only the scope, not the input
  authorize: (s: Scope, input: { id: string }) => s.tenant === input.id,
  handler: async () => 1,
});

// @ts-expect-error a policy name is not a policy
fn({ input: z.object({}), authorize: "signed", handler: async () => 1 });
fn({
  input: z.object({}),
  handler: async ({ scope }) => {
    // @ts-expect-error internal functions without a policy keep the nullable actor
    scope.actor.length;
  },
});

const authorizedQ = fn({ input: z.object({}), authorize: anyone, handler: async () => 1 });
// errors are defined, raised with ctx.error, and return AppError, so `throw` works everywhere
const taken = error({ kind: "conflict", details: z.object({ id: z.number() }), message: (d) => `taken: ${d.id}` });
const nope = error();
fn({
  input: z.object({}),
  handler: async (ctx) => {
    throw ctx.error.notFound();
  },
});

fn({
  input: z.object({}),
  handler: async (ctx) => {
    throw ctx.error(taken, { id: 1 });
  },
});

listener({
  event: () => ev,
  handler: async (ctx) => {
    throw ctx.error(nope);
  },
});

fn({
  input: z.object({}),
  handler: async (ctx) => {
    // @ts-expect-error details its schema requires
    throw ctx.error(taken);
  },
});

fn({
  input: z.object({}),
  handler: async (ctx) => {
    // @ts-expect-error details of the right type
    throw ctx.error(taken, { id: "1" });
  },
});

fn({
  input: z.object({}),
  handler: async (ctx) => {
    // @ts-expect-error an error without details takes none
    throw ctx.error(nope, { id: 1 });
  },
});

// @ts-expect-error `invalid` is the library's own kind
error({ kind: "invalid" });
{
  const e: unknown = null;
  if (taken.is(e)) {
    const id: number = e.details.id;
    void id;
  } // narrowed by the error itself

  listener({ event: () => ev, retry: (err) => taken.is(err), handler: async () => {} });
  // the caller's try: typed by code, from the registry, no global
  void (async () => {
    const r = await registry.as({ actor: "a", tenant: "t" }).try(getOne, { id: "1" });
    if (!r.ok) {
      switch (r.error.code) {
        case "c.notFound":
          break; // a built-in: <module>.notFound
        case "c.getOne.forbidden":
          break; // a built-in: <function>.forbidden
        case "c.getOne.invalidInput": {
          const n: number = r.error.details.issues.length;
          void n;
          break;
        }
        // @ts-expect-error a code nobody defines
        case "c.nope":
          break;
        // @ts-expect-error built-ins are typed from the registered names too
        case "c.getOen.forbidden":
          break;
        default:
          throw r.error;
      }
    }
  })();

  // a registry's types by name, for helpers: its caller, its errors, its events, a function's input and output
  const caller: CallerOf<typeof registry> = registry.as({ actor: "a", tenant: "t" });
  const refusal = (e: AppErrorOf<typeof registry>) => (e.code === "c.notFound" ? 404 : 400);
  void (async () => {
    const r = await caller.try(getOne, { id: "1" });
    if (!r.ok) refusal(r.error);
  })();

  const stored = null as unknown as EventOf<typeof registry>;
  if (stored.name === "c.ev") {
    const id: string = stored.payload.id;
    void id;
  }

  // @ts-expect-error an event nobody exports
  if (stored.name === "c.nope") {
  }

  const input: Input<typeof getOne> = { id: "1" };
  const output: Output<typeof getOne> = null as unknown as Output<typeof getOne>;
  const schemaIn: Input<typeof transforming.payload> = null as never;
  void input;
  void output;
  void schemaIn;
  // `id` keeps a function's and an event's name in these types too
  const renamed = {
    send: fn({ id: "deliver", authorize: anyone, handler: async () => 1 }),
    sent: event({ id: "delivered", payload: z.object({}) }),
  };

  const reg2 = create({
    modules: { n: renamed },
    database: { adapter: memoryDatabase() },
    services: { mail: () => {} },
  });

  void (async () => {
    const r = await reg2.as({ actor: "a", tenant: "t" }).try(renamed.send);
    if (!r.ok) {
      switch (r.error.code) {
        case "n.deliver.forbidden":
          break;
        // @ts-expect-error the export name isn't the id
        case "n.send.forbidden":
          break;
        default:
          throw r.error;
      }
    }
  })();

  const sent = null as unknown as EventOf<typeof reg2>;
  const sentName: "n.delivered" = sent.name;
  void sentName;
}

// publishable: it says who may call it (output is optional: without it, the handler's type)
type IsPublishable<F> = F extends import("../../src/index.ts").PublishableFn ? true : false;
const publishable: IsPublishable<typeof authorizedQ> = true;
// @ts-expect-error nobody said who may call it
const unauthorized: IsPublishable<typeof getOne> = true;
// an inline policy counts too, and an inline guard still narrows
const inline = fn({ authorize: (s) => s.tenant !== "", handler: async () => 1 });
const inlineGuard = fn({
  authorize: (s): s is Signed => s.actor !== null,
  handler: async ({ scope }) => scope.actor.length,
});

const inlineOk: [IsPublishable<typeof inline>, IsPublishable<typeof inlineGuard>] = [true, true];
void publishable;
void unauthorized;
void inlineOk;
const transforming = event({ payload: z.object({ at: z.string().transform((s) => new Date(s)) }) });
fn({
  input: z.object({}),
  handler: async ({ emit }) => {
    await emit(transforming, { at: "2026-01-01" });
    // @ts-expect-error emit takes the schema input (string), not its output
    await emit(transforming, { at: new Date() });
  },
});

listener({
  event: () => transforming,
  handler: async (_, { at }) => {
    const d: Date = at;
    void d;
  },
});

// key and unique get the payload the handler gets; a timeout is in milliseconds
listener({ event: () => ev, key: (p) => p.id, unique: (p) => p.id, timeout: 30_000, handler: async () => {} });
listener({ event: () => transforming, key: (p) => p.at.toISOString(), handler: async () => {} });
// failed: the handler's ctx and payload (parsed), then the error
listener({
  event: () => transforming,
  queue: "mail",
  handler: async () => {},
  failed: async (ctx, { at }, error) => {
    const d: Date = at;
    const n: number = ctx.event.attempt;
    void d;
    void n;
    void error;
  },
});

// @ts-expect-error a queue is a name
listener({ event: () => ev, queue: 1, handler: async () => {} });
// @ts-expect-error a key is a string
listener({ event: () => ev, key: (p) => p.id.length, handler: async () => {} });
// @ts-expect-error only fields the payload has
listener({ event: () => ev, unique: (p) => p.missing, handler: async () => {} });
listener({ event: () => ev, scope: (p) => ({ actor: null, tenant: p.id }), handler: async () => {} }); // the whole scope, from the payload
// @ts-expect-error a listener's scope is one of the app's scopes, whole
listener({ event: () => ev, scope: (p) => ({ tenant: p.id }), handler: async () => {} });
import { createTestRegistry } from "../../src/testing.ts";
{
  createTestRegistry(registry, { services: { mail: () => {} } });
  // @ts-expect-error services are the registry's, by name
  createTestRegistry(registry, { services: { mial: () => {} } });
  // @ts-expect-error each one typed as the registry's
  createTestRegistry(registry, { services: { mail: 1 } });
  const t = createTestRegistry(registry);
  t.stub(getOne, async (_, input) => ({ id: input.id, n: 2 }));
  // @ts-expect-error stub must return the function's output type
  t.stub(getOne, async () => ({ nope: true }));
}

// meta: one shape declared in init, values set per function, typed in wrap
{
  const m = init<{ scope: Scope; meta: { tags?: string[]; agent?: boolean } }>();
  m.fn({ input: z.object({}), meta: { tags: ["a"], agent: false }, handler: async () => 1 });
  // @ts-expect-error meta must match the shape from init
  m.fn({ input: z.object({}), meta: { nope: 1 }, handler: async () => 1 });
  m.createRegistry({
    modules: {},
    wrap: async (call, next) => {
      const t: string[] | undefined = call.meta?.tags;
      void t;
      return next();
    },
  });

  // @ts-expect-error without a meta shape in init, functions can't set meta
  fn({ input: z.object({}), meta: { tags: [] }, handler: async () => 1 });
}

// a typo in the config is an error, not a silently ignored key
// @ts-expect-error `servises` isn't a Config key
init<{ scope: Scope; servises: { mail: () => void } }>();

// config: typed from init, read-only, required when declared, and test overrides are checked
{
  type AppConfig = { app: { url: string }; orders: { maxItems: number } };
  const c = init<{ scope: Scope; db: Store; config: AppConfig }>();
  const q = c.fn({
    input: z.object({}),
    handler: async ({ config }) => {
      const max: number = config.orders.maxItems;
      // @ts-expect-error config is read-only, all the way down
      config.orders.maxItems = 1;
      // @ts-expect-error unknown keys are errors
      config.orders.nope;
      return max;
    },
  });

  c.fn({ input: z.object({}), handler: async ({ config }) => config.app.url });
  c.listener({
    event: () => ev,
    handler: async ({ config }) => {
      const u: string = config.app.url;
      void u;
    },
  });

  const reg = c.createRegistry({
    modules: { m: { q } },
    database: { adapter: memoryDatabase() },
    config: { app: { url: "u" }, orders: { maxItems: 1 } },
  });

  // @ts-expect-error config is required when the app declares it
  c.createRegistry({ modules: {}, database: memoryDatabase() });
  const base = { modules: {}, database: memoryDatabase() };
  // @ts-expect-error a key you didn't declare is an error (picking secrets out stays explicit)
  c.createRegistry({ ...base, config: { app: { url: "u" }, orders: { maxItems: 1 }, stripeKey: "sk" } });

  createTestRegistry(reg, { config: { orders: { maxItems: 2 } } }); // any part, at any depth
  // @ts-expect-error a typo in a test override is a compile error
  createTestRegistry(reg, { config: { orders: { maxItem: 2 } } });
  // @ts-expect-error and so is a wrong type
  createTestRegistry(reg, { config: { orders: { maxItems: "2" } } });
}

// config edge cases: branded strings stay strings, arrays are read-only, undeclared config can't be passed
{
  const Url = z.string().brand<"Url">();
  type Brandy = { url: z.infer<typeof Url>; tags: string[] };
  const b = init<{ scope: Scope; config: Brandy }>();
  b.fn({
    input: z.object({}),
    handler: async ({ config }) => {
      const s: string = config.url; // a branded string is still a string
      // @ts-expect-error arrays in config are read-only
      config.tags.push("x");
      return s;
    },
  });

  const none = init<{ scope: Scope }>();
  // @ts-expect-error without a declared config, passing one is an error, not silently ignored
  none.createRegistry({ modules: {}, config: { url: "x" } });
  const plainReg = none.createRegistry({ modules: {} });
  // @ts-expect-error and so is overriding one in a test
  createTestRegistry(plainReg, { config: { url: "x" } });
}

// no input: leave `input` out, the handler takes only ctx, and callers write run(fn)
{
  const total = fn({ handler: async ({ scope }) => scope.tenant.length });
  const caller = create({ modules: {}, database: { adapter: memoryDatabase() }, services: { mail: () => {} } }).as({
    actor: null,
    tenant: "t",
  });

  const n: Promise<number> = caller.run(total);
  void n;
  void caller.run(total, undefined, { signal: AbortSignal.timeout(1000) });
  // @ts-expect-error a function with input still needs it
  void caller.run(getOne);
  // @ts-expect-error and a function without input takes nothing else
  void caller.run(total, { id: "x" });
}

// jobs.scope: load gets what store saved, and returns the app's scope
{
  type JobScopeApp = { actor: string | null; locale: string };
  const m = init<{ scope: JobScopeApp }>();
  m.createRegistry({
    modules: {},
    jobs: {
      scope: {
        store: (s) => ({ who: s.actor }),
        load: (_ctx, saved) => {
          // @ts-expect-error: only what store saved
          void saved.locale;
          return { actor: saved.who, locale: "es" };
        },
      },
    },
  });

  m.createRegistry({
    modules: {},
    jobs: {
      scope: {
        // load first: annotate its parameter, since TypeScript reads the object in order (or write store first)
        load: (_ctx, saved: { who: string | null }) => ({ actor: saved.who, locale: "es" }),
        store: (s) => ({ who: s.actor }),
      },
    },
  });

  m.createRegistry({
    modules: {},
    // @ts-expect-error: load must return the app's scope (or null)
    jobs: { scope: { load: () => ({ nope: 1 }) } },
  });

  // keeping the scope as it was, the documented escape hatch: `saved` is the app's scope, unannotated
  m.createRegistry({ modules: {}, jobs: { adapter: { async deliver() {} }, scope: { load: (_ctx, saved) => saved } } });
}

// load's ctx: the database, and the config
{
  type Db = { users: string[] };
  const m = init<{ scope: { id: string }; db: Db; config: { region: string } }>();
  m.createRegistry({
    modules: {},
    config: { region: "eu" },
    database: { adapter: {} as never },
    jobs: {
      scope: {
        load: async (ctx, saved) => {
          const d: Db = ctx.db;
          const r: string = ctx.config.region;
          void d;
          void r;
          return saved;
        },
      },
    },
  });
}

// Drizzle's synchronous SQLite drivers commit before an async transaction finishes, and Drizzle's types reject them
// @ts-expect-error "Sync drivers can't use async functions in transactions!"
drizzleAdapter(bunSqlite({ client: new Database(":memory:") }));

// cron: a handler, like a listener's; ctx.scope is the scope it declares, and that scope is the app's
{
  const needs = fn({ input: z.object({ n: z.number() }), handler: async () => 1 });
  cron({
    schedule: "* * * * *",
    scope: { actor: "system", tenant: "all" },
    async handler(ctx) {
      const actor: "system" = ctx.scope.actor; // the declared scope, not the whole union
      const at: string = ctx.cron.scheduledAt;
      const attempt: number = ctx.cron.attempt;
      await ctx.run(needs, { n: 1 });
      // @ts-expect-error input typed by the function
      await ctx.run(needs, { n: "1" });
      void actor;
      void at;
      void attempt;
    },
  });

  // @ts-expect-error scope must be the app's
  cron({ schedule: "* * * * *", scope: { nope: 1 }, handler: async () => {} });
  // @ts-expect-error the work is the handler: no run
  cron({ schedule: "* * * * *", scope: { actor: "system", tenant: "all" }, run: () => needs, handler: async () => {} });
}

// One database type for fn, on each driver, including relational reads in nested transactions.
{
  const accounts = pgTable("accounts", { id: integer().primaryKey() });
  const orders = pgTable("orders", { accountId: integer().notNull() });
  const relations = defineRelations({ accounts, orders }, (r) => ({
    accounts: { orders: r.many.orders({ from: r.accounts.id, to: r.orders.accountId }) },
  }));

  type Db = DrizzlePgDatabase<typeof relations>;
  type Config = { scope: Scope; db: Db };
  type HelperCtx = Omit<SdkCtx<Config>, "db">;
  const lockAccount = (ctx: HelperCtx, db: Db, id: number) => {
    // @ts-expect-error helpers take the database as a parameter
    ctx.db;
    return db.select().from(accounts).where(eq(accounts.id, id)).for("update");
  };

  const { fn, event, workflow, createRegistry } = init<Config>();
  const happened = event({ payload: z.string() });
  const wait = workflow({
    waits: { decision: z.object({ value: z.string() }) },
    async handler(ctx) {
      return ctx.wait("decision");
    },
  });

  const list = fn({
    authorize: signed,
    handler: async (ctx) => {
      const actor: string = ctx.scope.actor;
      const rows = await ctx.db.query.accounts.findMany({ with: { orders: true } });
      const accountId: number = rows[0]!.orders[0]!.accountId;
      return { actor, accountId };
    },
  });

  workflow({
    async handler(ctx) {
      return ctx.step(list);
    },
  });

  const book = fn({
    handler: async (ctx) =>
      ctx.db.transaction(async (tx) =>
        tx.transaction(async (nested) => {
          await lockAccount(ctx, nested, 1);
          // @ts-expect-error transaction is not a run option
          await ctx.run(list, undefined, { transaction: true });
          const result = await ctx.run(list, undefined, {
            db: nested,
            scope: { actor: "a", tenant: "t" },
            signal: new AbortController().signal,
          });

          await ctx.emit(happened, "x", { db: nested });
          await ctx.schedule(list, undefined, { delay: 0, db: nested });
          await ctx.start(wait, undefined, { runId: "x", db: nested });
          await ctx.resume(wait, "x", { wait: "decision", value: { value: "yes" } }, { db: nested });
          await ctx.cancel(wait, "x", { db: nested });
          // @ts-expect-error only the declared database can be handed on
          await ctx.run(list, undefined, { db: {} });
          return result.accountId;
        }),
      ),
  });

  const modules = { x: { list, book, happened, wait } };
  const pg = pglite.mock({ relations });
  const js = postgresJs.mock({ relations });
  const node = nodePostgres.mock({ relations });
  const registry = createRegistry({ modules, database: { adapter: drizzleAdapter(pg) } });
  createRegistry({ modules, database: { adapter: drizzleAdapter(js) } });
  createRegistry({ modules, database: { adapter: drizzleAdapter(node) } });
  const accepts = async (db: Db) => db.query.accounts.findMany({ with: { orders: true } });
  accepts(pg);
  accepts(js);
  accepts(node);
  pg.transaction(async (tx) => {
    await accepts(tx);
    await tx.transaction(accepts);
  });

  js.transaction(async (tx) => {
    await accepts(tx);
    await tx.transaction(accepts);
  });

  node.transaction(async (tx) => {
    await accepts(tx);
    await tx.transaction(accepts);
  });

  toAITool(registry.as({ actor: "a", tenant: "t" }), list);
  // @ts-expect-error a registry caller cannot supply a database
  registry.as({ actor: "a", tenant: "t" }).run(list, undefined, { db: {} as Db });
  type Tx = Parameters<Parameters<typeof js.transaction>[0]>[0];
  const txOnly = init<{ scope: Scope; db: Tx }>();
  // @ts-expect-error the root database must also implement the declared db type
  txOnly.createRegistry({ modules: {}, database: { adapter: drizzleAdapter(js) } });
  const plain = init<{ scope: Scope; db: DrizzlePgDatabase }>();
  plain.createRegistry({ modules: {}, database: { adapter: drizzleAdapter({} as PgliteDatabase) } });
  plain.createRegistry({ modules: {}, database: { adapter: drizzleAdapter({} as PostgresJsDatabase) } });
  plain.createRegistry({ modules: {}, database: { adapter: drizzleAdapter({} as NodePgDatabase) } });
}

// no db: the type says what to do
{
  const n = init<{ scope: Scope }>();
  const says = (_: { readonly setupError: "Add db to the Config you pass to init" }) => {};

  n.fn({ handler: async (ctx) => says(ctx.db) });
  // @ts-expect-error no database was declared
  n.fn({ handler: async (ctx) => ctx.db.select() });
  n.createRegistry({ modules: {} });
}

// meta: one shape per init, yours plus what your integrations read, on functions, listeners and crons
{
  type AppMeta = { area: "shop" | "orders" };
  type QueueMeta = { queue?: { priority: number } }; // someone else's adapter
  const shop = init<{ scope: Scope; meta: AppMeta & AIMeta & QueueMeta }>();
  const happened = shop.event({ payload: z.object({}) });
  shop.fn({ meta: { area: "shop", ai: { description: "Ship it" } }, handler: async () => 1 });
  shop.listener({ event: () => happened, meta: { area: "orders", queue: { priority: 1 } }, handler: async () => 1 });
  shop.createRegistry({
    modules: {},
    wrap: async (call, next) => {
      const seen: [AppMeta["area"] | undefined, string | undefined, object | undefined] = [
        call.meta?.area,
        call.meta?.ai?.description,
        call.meta?.queue,
      ];

      void seen;
      return next();
    },
  });

  // @ts-expect-error a typo inside an integration's options
  shop.fn({ meta: { area: "shop", ai: { tol: true } }, handler: async () => 1 });
  // @ts-expect-error the app's own part is still required
  shop.fn({ meta: { ai: { description: "x" } }, handler: async () => 1 });

  const admin = init<{ scope: Scope; meta: AIMeta }>();
  admin.fn({ meta: { ai: {} }, handler: async () => 1 });
  // @ts-expect-error this init didn't add the queue
  admin.fn({ meta: { queue: { priority: 1 } }, handler: async () => 1 });
  const bare = init<{ scope: Scope }>();
  const changed = bare.event({ payload: z.object({}) });
  // @ts-expect-error no meta declared, so there's none to set
  bare.listener({ event: () => changed, meta: { anything: 1 }, handler: async () => 1 });
}

// three ways: the database is the queue, the queue alone, or an outbox in front of a queue
{
  const database = drizzleAdapter({} as PgliteDatabase);
  const queue = { async deliver() {} };
  // @ts-expect-error it takes the registry's database: nothing to pass
  databaseQueue(database);
  databaseQueue({ lease: 60_000, runIn: "worker" });
  outbox(queue, { lease: 60_000 });
  // @ts-expect-error behind an outbox, the queue's consumers run the jobs
  outbox(queue, { runIn: "worker" });
  // @ts-expect-error an outbox is in front of a queue
  outbox(database);
  // @ts-expect-error maxAttempts counts sends, and a database queue sends nothing
  databaseQueue({ maxAttempts: 3 });
}

// an adapter that keeps jobs needs jobs.scope
{
  const { createRegistry } = init<{ scope: { userId: string; role: string } }>();
  const queue: JobsAdapter = { async deliver() {} };
  createRegistry({ modules: {}, jobs: { adapter: inProcess() } });
  createRegistry({ modules: {}, jobs: { adapter: queue, scope: { load: (_ctx, saved) => saved } } });
  createRegistry({
    modules: {},
    jobs: {
      adapter: queue,
      scope: { store: (s) => ({ id: s.userId }), load: (_ctx, saved) => ({ userId: saved.id, role: "today" }) },
    },
  });
}

// another ORM: the seam is `query` on the adapter (Prisma's shape)
{
  interface PrismaTx {
    $queryRawUnsafe<T = unknown>(query: string, ...values: any[]): Promise<T>;
    booking: { count(): Promise<number> };
  }
  interface PrismaClient extends PrismaTx {
    $transaction<R>(fn: (tx: PrismaTx) => Promise<R>): Promise<R>;
  }
  const prisma = {} as PrismaClient;
  const database = {
    db: prisma,
    transaction: (fn) => prisma.$transaction(fn),
    query: (client, text, params) => client.$queryRawUnsafe(text, ...params),
  } satisfies SqlDatabase<PrismaClient, PrismaTx>;

  // @ts-expect-error without query, jobs can't use your database
  ({ db: prisma, transaction: (fn) => prisma.$transaction(fn) }) satisfies SqlDatabase<PrismaClient, PrismaTx>;
  const { createRegistry } = init<{ scope: { who: string }; db: PrismaTx }>();
  createRegistry({
    modules: {},
    database: { adapter: database },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });
}

// SQLite: one function that opens it, the same names, and async savepoints
{
  const open = () => bunSqlite({ client: new Database("app.db") });
  const database = sqlite.drizzleAdapter(open);
  const { fn, createRegistry } = init<{ scope: object; db: sqlite.DrizzleSqliteDatabase<ReturnType<typeof open>> }>();
  createRegistry({
    modules: {},
    database: { adapter: database },
    jobs: { adapter: sqlite.databaseQueue(), scope: { load: (_ctx, saved) => saved } },
  });

  fn({ handler: async (ctx) => ctx.db.transaction(async (tx) => tx.transaction(async (nested) => nested.select())) });
  // @ts-expect-error the function, not a connection
  sqlite.drizzleAdapter(open());
}

// A module defined with another init() would run with this registry's scope: an error, events aside
{
  const shop = init<{ scope: { user: string | null } }>();
  const admin = init<{ scope: { admin: string } }>();
  const placed = shop.event({ payload: z.object({ id: z.string() }) });
  const refund = shop.fn({ handler: async (ctx) => ctx.scope.user });
  const audit = shop.listener({ event: () => placed, handler: async () => {} });
  const sweep = shop.cron({ schedule: "0 * * * *", scope: { user: null }, handler: (ctx) => ctx.run(refund) });
  const ban = admin.fn({ handler: async (ctx) => ctx.scope.admin });
  admin.fn({
    async handler(ctx) {
      // @ts-expect-error a private function from another init cannot run with this scope
      await ctx.run(refund);
    },
  });

  admin.createRegistry({ modules: { admin: { ban, placed } } });
  const annotated: Fn = ban; // a type that lost its init passes: nothing to tell
  admin.createRegistry({ modules: { admin: { annotated } } });
  // @ts-expect-error a function from the shop's init
  admin.createRegistry({ modules: { admin: { ban, refund } } });
  // @ts-expect-error a listener from the shop's init
  admin.createRegistry({ modules: { admin: { audit } } });
  // @ts-expect-error a cron from the shop's init
  admin.createRegistry({ modules: { admin: { sweep } } });
}

// `when` gets the event's parsed payload, and is sync: a Promise would always pass
{
  listener({ event: () => ev, when: (p) => p.id !== "", handler: async () => {} });
  // @ts-expect-error async: a Promise is truthy, so it would never filter
  listener({ event: () => ev, when: async (p) => p.id !== "", handler: async () => {} });
}

// `fn.input` is the schema as written, so a form derives from the function it calls. Without input it's undefined.
const noInput = fn({ handler: async () => 1 });
const idOnly = getOne.input.pick({ id: true });
const idField: z.ZodString = getOne.input.shape.id;
const nothing: undefined = noInput.input;
// @ts-expect-error a function without input has no schema to pick from
noInput.input.pick;

// Integrations take what runs any function: a Caller, or a function's, listener's or cron's ctx.
{
  const tool = fn({ input: z.object({ id: z.string() }), authorize: anyone, handler: async () => 1 });
  fn({
    handler: async (ctx) => {
      toAITool(ctx, tool);
      const c: ORPCContext<Scope> = { caller: ctx };
      void c;
    },
  });

  listener({
    event: () => ev,
    handler: async (ctx) => {
      toAITool(ctx, tool);
    },
  });

  cron({
    schedule: "0 * * * *",
    scope: { actor: null, tenant: "t" },
    handler: async (ctx) => {
      toAITool(ctx, tool);
    },
  });

  const caller = {} as Caller<Scope>;
  const like: CallerLike<Scope> = caller;
  toAITool(like, tool);
}

// an event keeps its payload schema as written, so a stored row is checked with it, no cast and no copy
{
  const escalated = event({ payload: z.object({ reason: z.string() }) });
  const waited = event({ id: "waited", payload: z.object({ until: z.string().nullable() }) });
  const row = z.discriminatedUnion("name", [
    z.object({ name: z.literal("tasks.escalated"), data: escalated.payload }),
    z.object({ name: z.literal("tasks.waited"), data: waited.payload }),
  ]);

  const parsed = row.parse({ name: "tasks.waited", data: { until: null } });
  if (parsed.name === "tasks.waited") {
    const until: string | null = parsed.data.until;
    void until;
  }

  // @ts-expect-error a payload the schema doesn't have
  if (parsed.name === "tasks.escalated") parsed.data.until;
}

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

const stepAction = fn({
  authorize: anyone,
  async handler(ctx) {
    const key: string | undefined = ctx.stepId;
    if (key === undefined) return "ordinary";
    return key;
  },
});

const refused = error();
const approval = workflow({
  id: "askOwner",
  input: z.string().transform(Number),
  output: z.string().transform(Number),
  waits: {
    decision: z.object({ approved: z.string() }).transform(({ approved }) => ({ approved: approved === "yes" })),
    assigned: z.object({ user: z.number() }),
  },
  async handler(ctx, count) {
    type ParsedInput = Assert<Equal<typeof count, number>>;
    type Context = Assert<Equal<keyof typeof ctx, "step" | "sleep" | "wait" | "workflow" | "error">>;
    const metadata: { runId: string; name: string; createdAt: string } = ctx.workflow;
    const decision = await ctx.wait("decision");
    type Untimed = Assert<Equal<typeof decision, { approved: boolean }>>;
    const timed = await ctx.wait("assigned", { timeout: 1_000, step: "assignment" });
    type Timed = Assert<Equal<typeof timed, { user: number } | null>>;
    const stepResult: string = await ctx.step(stepAction);
    await ctx.step(stepAction, undefined, { step: "call", attempts: 2, unstableInput: true });
    await ctx.step(getOne, { id: "a" });
    await ctx.sleep({ delay: 1_000 });
    await ctx.sleep({ at: new Date(), step: "tomorrow" });
    // @ts-expect-error a wait must be declared
    await ctx.wait("unknown");
    // @ts-expect-error sleep requires one time form
    await ctx.sleep({});
    // @ts-expect-error sleep cannot specify both time forms
    await ctx.sleep({ delay: 1_000, at: new Date() });
    // @ts-expect-error workflows have step, not run
    await ctx.run(stepAction);
    // @ts-expect-error a workflow is not a function step
    await ctx.step(emptyWorkflow);
    // @ts-expect-error scope cannot be overridden
    await ctx.step(stepAction, undefined, { attempts: 2, scope: { actor: null, tenant: "t" } });
    // @ts-expect-error a step cannot override the signal
    await ctx.step(stepAction, undefined, { attempts: 2, signal: new AbortController().signal });
    // @ts-expect-error transaction is not a step option
    await ctx.step(stepAction, undefined, { transaction: true });
    // @ts-expect-error workflow runs cannot be AI tools' callers
    toAITool(ctx, stepAction);
    if (!decision.approved) throw ctx.error(refused);
    return String(count);
  },
});

const emptyWorkflow = workflow({
  async handler(ctx) {
    // @ts-expect-error a workflow without waits cannot wait
    await ctx.wait("decision");
    return { done: true as const };
  },
});

type RawWorkflowInput = Assert<Equal<Input<typeof approval>, string>>;
type ParsedWorkflowOutput = Assert<Equal<Output<typeof approval>, number>>;
type InferredWorkflowOutput = Assert<Equal<Output<typeof emptyWorkflow>, { done: true }>>;

workflow({
  // @ts-expect-error a wait schema must produce an object
  waits: { invalid: z.string() },
  async handler() {},
});

workflow({
  // @ts-expect-error arrays are not wait objects
  waits: { array: z.array(z.string()) },
  async handler() {},
});

workflow({
  // @ts-expect-error a Date output is not a plain wait object
  waits: { date: z.date() },
  async handler() {},
});

workflow({
  // @ts-expect-error a Map output is not a plain wait object
  waits: { map: z.map(z.string(), z.string()) },
  async handler() {},
});

workflow({
  // @ts-expect-error every member of a wait output union needs to be plain
  waits: { mixed: z.union([z.object({ value: z.string() }), z.array(z.string())]) },
  async handler() {},
});

const undefinedInput = z.undefined();
const explicitInput = workflow({ input: undefinedInput, async handler() {} });
type ExplicitInputSchema = Assert<Equal<typeof explicitInput.input, typeof undefinedInput>>;
type AbsentInputSchema = Assert<Equal<typeof emptyWorkflow.input, undefined>>;
const optionalWorkflow = workflow({
  input: z.string().optional(),
  async handler(_ctx, input) {
    return input;
  },
});

const publishedWorkflow: WorkflowDef = approval;
const beginApproval = fn({
  async handler(ctx) {
    await ctx.start(optionalWorkflow);
    await ctx.start(optionalWorkflow, undefined, { runId: "optional" });
    await ctx.start(emptyWorkflow);
    await ctx.start(emptyWorkflow, undefined, { runId: "explicit" });
    const started: { runId: string; existing: boolean } = await ctx.start(approval, "1", { runId: "approval" });
    const resumed: "resumed" | "kept" | "finished" | "missing" = await ctx.resume(approval, started.runId, {
      wait: "decision",
      value: { approved: "yes" },
    });

    await ctx.resume(approval, started.runId, { wait: "assigned", value: { user: 1 } });
    const cancelled: boolean = await ctx.cancel(approval, started.runId);
    // @ts-expect-error workflow input does not allow undefined
    await ctx.start(approval);
    // @ts-expect-error callers pass raw input
    await ctx.start(approval, 1);
    // @ts-expect-error resume takes the raw input of the selected wait
    await ctx.resume(approval, started.runId, { wait: "decision", value: { approved: true } });
    // @ts-expect-error input for the other wait is not valid
    await ctx.resume(approval, started.runId, { wait: "decision", value: { user: 1 } });
    await ctx.resume(approval, started.runId, {
      // @ts-expect-error only declared wait names are accepted
      wait: "missing",
      value: { user: 1 },
    });

    // @ts-expect-error wait names are strings even when the resume value matches
    await ctx.resume(approval, started.runId, { wait: 1, value: { user: 1 } });
    // @ts-expect-error there are no waits on this definition
    await ctx.resume(emptyWorkflow, started.runId, { wait: "decision", value: {} });
    const wait = Math.random() < 0.5 ? "decision" : "assigned";
    // @ts-expect-error a value for one wait cannot accompany an undecided wait name
    await ctx.resume(approval, started.runId, { wait, value: { user: 1 } });
    // @ts-expect-error cancellation only takes db options
    await ctx.cancel(approval, started.runId, { reason: "stop" });
  },
});

const otherWorkflow = init<{ scope: { foreign: true } }>().workflow({ async handler() {} });
create({
  // @ts-expect-error another init's workflow has incompatible ownership
  modules: { approvals: { otherWorkflow } },
  database: { adapter: memoryDatabase() },
  services: { mail: () => {} },
});

const workflowRegistry = create({
  modules: { approvals: { approval, emptyWorkflow, optionalWorkflow, beginApproval } },
  database: { adapter: memoryDatabase() },
  services: { mail: () => {} },
});

async function workflowOperators(ctx: WorkflowCtx) {
  const names: string[] = workflowRegistry.definitions.workflows.map((entry) => entry.id);
  const def = workflowRegistry.definitions.workflows[0]?.workflow;
  const workflows: Workflows = workflowRegistry.workflows;
  const runId = "approval";
  const byId = await workflows.get("x.y", runId);
  type RunById = Assert<Equal<typeof byId, WorkflowRun<unknown, unknown> | null>>;
  const run = await workflows.get(approval, runId);
  type RunByDefinition = Assert<Equal<typeof run, WorkflowRun<string, number> | null>>;
  const address = { runId };
  // @ts-expect-error run operators take the run ID as a string
  await workflows.get(approval, address);
  const status: WorkflowRunStatus | undefined = run?.status;
  if (run?.status === "done") {
    const output: number = run.output;
    // @ts-expect-error a completed run has no wait
    run.waitingFor;
  }

  if (run?.status === "failed") {
    const detail: string = run.error.message;
    // @ts-expect-error a failed run has no output
    run.output;
  }

  if (run?.status === "waiting") {
    const deadline: string | null = run.deadline;
    // @ts-expect-error a waiting run has no error
    run.error;
  }

  const retried: boolean = await workflows.retry(approval, runId);
  // @ts-expect-error retry requires a workflow definition
  await workflows.retry("x.y", runId);
  const cancelled: boolean = await workflows.cancel(approval, runId);
  const pruned: number = await workflows.prune({ before: new Date() });
  await workflowRegistry.jobs.sweep();
  // @ts-expect-error workflow contexts cannot satisfy CallerLike
  const callerLike: CallerLike = ctx;
  const result = await workflowRegistry.as({ actor: null, tenant: "t" }).try(beginApproval);
  if (!result.ok) {
    if (result.error.code === "approvals.askOwner.differentInput") {
      const details: undefined = result.error.details;
    }

    if (result.error.code === "approvals.emptyWorkflow.differentInput") {
      const details: undefined = result.error.details;
    }
  }
}

declare const wake: WorkflowJob;

function wakeStorage() {
  // @ts-expect-error wake signals have no Postgres jobs row
  const pgJob: (typeof jobsTable.$inferInsert)["job"] = wake;
  // @ts-expect-error wake signals have no SQLite jobs row
  const sqliteJob: (typeof sqlite.jobsTable.$inferInsert)["job"] = wake;
  // @ts-expect-error wake signals cannot be persisted as failed jobs
  void sqlite.failedJobs().fail(wake, new Error());
}

const bookingInput = z.object({ bookingId: z.uuid() });
const remindToPay = fn({ input: bookingInput, async handler() {} });
const expire = fn({ input: bookingInput, async handler() {} });
const awaitPayment = workflow({
  input: bookingInput,
  waits: { paid: z.object({ chargeId: z.string() }) },
  async handler(ctx, { bookingId }) {
    await ctx.sleep({ delay: 12 * 60 * 60 * 1000 });
    await ctx.step(remindToPay, { bookingId });
    const paid: { chargeId: string } | null = await ctx.wait("paid", { timeout: 12 * 60 * 60 * 1000 });
    if (paid === null) await ctx.step(expire, { bookingId }, { attempts: 5 });
  },
});

const requestPayment = fn({
  input: awaitPayment.input,
  async handler(ctx, { bookingId }) {
    await ctx.start(awaitPayment, { bookingId }, { runId: bookingId, scope: ctx.scope });
    return { id: bookingId };
  },
});

fn({
  async handler(ctx) {
    const bookingId = "booking";
    const chargeId = "charge";
    await ctx.resume(awaitPayment, bookingId, { wait: "paid", value: { chargeId } });
    await ctx.cancel(awaitPayment, bookingId);
  },
});

async function paymentWorkflowTest(guestScope: Scope, requestInput: Input<typeof requestPayment>) {
  const t = createTestRegistry(workflowRegistry, { jobs: "manual", now: new Date("2026-06-01T09:00:00Z") });
  await t.begin();
  try {
    const { id: bookingId } = await t.as(guestScope).run(requestPayment, requestInput);
    t.stub(remindToPay, async () => {});
    await t.jobs.drain({ until: new Date("2026-06-01T21:00:00Z") });
    const run: WorkflowRun<Input<typeof awaitPayment>, void> | null = await t.registry.workflows.get(
      awaitPayment,
      bookingId,
    );
  } finally {
    await t.rollback();
  }
}

import { cloudflareQueue, handleQueue, handleScheduled, type QueueBatch } from "../../src/cloudflare.ts";
import * as pg from "../../src/drizzle/pg.ts";
import { work } from "../../src/node.ts";
import * as pgSql from "../../src/postgres.ts";
import * as sqliteSql from "../../src/sqlite.ts";

function workflowHosts(
  binding: Parameters<typeof cloudflareQueue>[0],
  batch: QueueBatch,
  controller: { scheduledTime: number },
) {
  const adapters: JobsAdapter[] = [databaseQueue(), outbox(cloudflareQueue(binding)), sqlite.databaseQueue()];
  const schemas: string[] = [
    pg.workflowsSchema,
    sqlite.workflowsSchema,
    pgSql.workflowsSchema,
    sqliteSql.workflowsSchema,
  ];

  const tables = [
    pg.workflowRunsTable,
    pg.workflowStepsTable,
    pg.workflowInboxTable,
    sqlite.workflowRunsTable,
    sqlite.workflowStepsTable,
    sqlite.workflowInboxTable,
  ];

  const stop = work(workflowRegistry, { concurrency: 5 });
  void stop({ timeout: 30_000 });
  void handleQueue(workflowRegistry, batch);
  void handleScheduled(workflowRegistry, controller);
}

// A payload or input cannot widen the definition's union.
{
  const state = z.object({ status: z.enum(["open", "closed"]) });
  const changed = event({ payload: state });
  const task = fn({ input: state, async handler() {} });
  const wait = workflow({ input: state, waits: { changed: state }, async handler() {} });
  fn({
    async handler(ctx) {
      // @ts-expect-error the event's union does not contain this value
      await ctx.emit(changed, { status: "clsoed" });
      // @ts-expect-error the function's union does not contain this value
      await ctx.schedule(task, { status: "clsoed" }, { delay: 0 });
      // @ts-expect-error the workflow's union does not contain this value
      await ctx.start(wait, { status: "clsoed" });
      // @ts-expect-error the wait's union does not contain this value
      await ctx.resume(wait, "x", { wait: "changed", value: { status: "clsoed" } });
    },
  });
}
