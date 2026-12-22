---
name: logic-sdk
description: Write and change business logic with logic-sdk (functions, transactions, events, listeners, policies, modules, tests). Use when adding a module or function, wiring createRegistry, writing authorize policies or can* checks, emitting events, or testing with createTestRegistry.
---

# Business logic with logic-sdk

Follow the rules exactly. The file layout is a recommendation.

**All durations are in milliseconds. Times you pass are `Date` objects. Times the API returns are ISO strings.**

## Where things go

The layout for a new app. The SDK and its CLI read any other: in an app that has its own, follow that one.

```
src/
  logic/
    init.ts          init<Config>() and shared types (below)
    policies.ts      Scope and sync policies over it (anyone, member, admin)
    registry.ts      createRegistry({ modules: { pricing, bookings } })
    pricing.ts       functions, events, errors, listeners and helpers
    bookings/        a module split by topic when it grows
      index.ts       re-exports its public definitions
      checkout.ts
  db/schema.ts       the tables, or `export * from "./schemas/bookings"` when there are many
  rpc.ts             the API: only what it publishes is reachable
  server.ts          the entry
```

Business logic lives in `src/logic/`. It imports the tables from `src/db/`, and nothing from the app's routes, UI or server: those import it.
Start with one file and keep private definitions unexported. Split by topic when the file becomes hard to read. Export only the public definitions from the folder's `index.ts`. Any module may read any table, for a join for example: filter by account there too. Change rows through the module that owns their rules, so its checks, locks and events aren't skipped. Keep `import * as bookings from "./bookings"` when the file becomes a folder.

```ts
// src/logic/init.ts
import { init } from "logic-sdk";
import type { DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

type Config = { scope: Scope; db: DrizzlePgDatabase; services: Services };

export const { fn, event, listener, cron, workflow, error, createRegistry } =
  init<Config>();

export type Db = Config["db"];
```

Use your ORM's database type, one that accepts its transactions too. For relational queries use `DrizzlePgDatabase<typeof relations>`. For SQLite use `DrizzleSqliteDatabase<ReturnType<typeof open>>`.

New module: create a file in `src/logic/`, then add one line to `createRegistry({ modules })` in `src/logic/registry.ts`.

An app on several hosts uses `modules.ts` (`export const modules = { bookings, ... }`) in place of `registry.ts`. Each host builds its own registry from `modules` in its own file, such as `src/shop/node.ts` (see `examples/shop`).

## Writing a function

```ts
// src/logic/bookings/store.ts
type BookingKey = { accountId: string; bookingId: string };

export async function lockBooking(
  db: Db,
  { accountId, bookingId }: BookingKey,
) {
  const [b] = await db
    .select()
    .from(bookings)
    .where(and(eq(bookings.accountId, accountId), eq(bookings.id, bookingId)))
    .for("update");

  return b;
}

export const canCancel = (actor: Actor, b: BookingRow) =>
  actor.role === "agent" ||
  actor.role === "admin" ||
  (actor.role === "owner" && b.status === "pending");

// src/logic/bookings/bookings.ts
export const alreadyCancelled = error(); // kind "rejected"; details and message optional

/** Cancel a booking and free its dates */
export const cancel = fn({
  input: z.object({ bookingId: z.uuid() }),
  output: Booking, // what callers may see: unknown fields stripped
  authorize: staff, // who may call it, on every call; narrows ctx.scope
  async handler(ctx, input) {
    return ctx.db.transaction(async (tx) => {
      const key = {
        accountId: ctx.scope.accountId,
        bookingId: input.bookingId,
      };

      const b = await lockBooking(tx, key);
      if (!b) throw ctx.error.notFound();
      if (!canCancel(ctx.scope.actor, b)) throw ctx.error.deny();
      if (b.status === "cancelled") throw ctx.error(alreadyCancelled);

      await ctx.cancel(awaitPayment, b.id, { db: tx });
      await ctx.run(availability.release, { sourceId: b.id }, { db: tx });

      const updated = await setStatus(tx, { ...key, status: "cancelled" });
      await ctx.emit(cancelled, { bookingId: b.id }, { db: tx });

      return updated;
    });
  },
});
```

## Rules

### Transactions

1. **Every function that writes opens its transaction with `ctx.db.transaction(async (tx) => ...)`, even for one write. Inside it, use `tx`, never `ctx.db`.** Pass `{ db: tx }` to every `run`, `emit`, `schedule`, `start`, `resume` and `cancel`. Await each one before the next. The called function gets `tx` as its database. A transaction it opens is a savepoint.

   Inside the transaction, the wrong version:

   ```ts
   await ctx.run(availability.release, { sourceId: b.id });
   await ctx.emit(cancelled, { bookingId: b.id });
   ```

   The right version:

   ```ts
   await ctx.run(availability.release, { sourceId: b.id }, { db: tx });
   await ctx.emit(cancelled, { bookingId: b.id }, { db: tx });
   ```

   On Postgres the SDK refuses neither of the wrong calls. The nested write and the event's jobs in a jobs table can commit on their own and survive the outer rollback. PGlite can hang on its single connection. On SQLite a nested write waits five seconds and fails. Add the ast-grep rule next to this file to the app's lint script: it finds every call that forgot. `ast-grep scan --rule node_modules/logic-sdk/skills/logic-sdk/pass-db-in-transaction.yml src/logic`.

2. **Read and lock what you decide on inside the same transaction.** Use `FOR UPDATE` or a conditional write that checks the rule and locks the row in one statement (see shop's `setStatus`). To survive a failure, wrap that part in `tx.transaction(async (nested) => ...)` and pass `{ db: nested }` to its calls. With a jobs table its jobs roll back too. Without a savepoint, a failed SQL statement on Postgres aborts the transaction. The SDK does not retry a deadlock or serialization failure (job and step attempts are separate): lock rows and shared `unique` and `replace` keys in one order. Await everything. A late statement can run after its transaction ends, even inside another request's transaction with node-postgres.

3. **No email, HTTP or payments inside a transaction.** Emit an event and react in a listener when the effect depends on a write. For a provider call that must happen first, do it outside the transaction (like checkout). All function, listener and cron contexts have `services`. `emit` and `schedule` check plain JSON and schemas at the call and write jobs through the database you pass when using a jobs table. A call that was handed a database hands its jobs to its caller. One that wasn't sends them when it ends, or when the job it runs in settles. With a jobs table, another worker can take a committed job at once. A jobs table delivers only jobs that committed, even if the function throws later. `inProcess()` and a queue on its own drop a failed call's jobs and can't detect a caught rollback.

### Other rules

4. **Call other modules only with `run(otherModule.fn, input)`.** Import them by module name, such as `import * as availability from "./availability"`. Use only their public definitions.
5. **Within a module, use plain helpers.** Pass the database first (if needed), then an object with exact values so string IDs cannot be swapped. One value can stand alone. Helpers return data. Keep `ctx`, the whole scope and app errors in the handler. Use `ctx.run` for a function's policy, validation and tracing. Keep helpers private. A private function can't be scheduled, published or run from a test. Test it through its registered caller.
6. **Always filter account-owned rows by `ctx.scope.accountId`**, writes included. Helpers require `accountId`, so its omission is a type error. If the row is missing, the handler throws `ctx.error.notFound()`. Scope is who and where (actor, account, locale). Input is what.
7. **Authorize every function a user, client or AI tool may call.** `authorize: member` (a policy from `src/logic/policies.ts`): sync, reads only scope, runs on every call including nested ones. Publish in `src/rpc.ts` (`toORPCProcedure(fn)`) or an agent's tools (`toAITool(caller, fn)`); both refuse one without `authorize`. The ctx is a caller (`toAITool(ctx, fn)`). Run a function as the agent with `ctx.run(respond, input, { scope: agentScope })` and build its tools there, never a hand-made `Caller`. Spread AI SDK options on: `{ ...toAITool(ctx, fn), toModelOutput }`. Hand-written routes and Server Actions must run only functions with `authorize`. A signed-out library callback (reset email, payment webhook) checks its proof (token, signature), runs an internal function with the signed-out scope and identity as input; that function emits for its listener. Never a system scope from a request. Give published functions an `output` so nothing unintended leaves. Output validation follows the handler; its transaction may already be committed.
8. **Record rules are `can*` predicates.** Load with the account ID, then `if (!canX(ctx.scope.actor, record)) throw ctx.error.deny();`. `can*` is sync, its result is always used, and the same predicate feeds UI flags in list functions: `can: { cancel: canCancel(actor, b) }`. A rule that must hold at commit goes in the write's `WHERE` or a `FOR UPDATE` read.
9. **Errors are defined, then raised.** In the module, one export per refusal: `export const minNights = error({ details: z.object({ min: z.number() }), message: "Stay at least $min nights" })`. Code: `"<module>.<export>"` (`id` preserves it on rename). Default kind `"rejected"` means a rule said no, `"conflict"` means someone got there first. Details are checked when raised, and only what the schema keeps leaves. Messages interpolate `$name` or use a function of the details; the default is a sentence for the kind ("Not found"). Export errors from the module. Raise your own module's in a handler with `throw ctx.error(minNights, { min: 3 })`; `ctx.error.notFound()` and `ctx.error.deny()` are built in. Run another module's function and let it refuse. Check with `minNights.is(e)`, which types its details. At the edge: `const r = await caller.try(fn, input); if (!r.ok) switch (r.error.code) { case "bookings.minNights": …; default: throw r.error }` (typed by code). Always rethrow unhandled refusals so the error handler answers with status and message. Translate a service's errors where you call it: `catch (e) { if (e instanceof StripeCardError) throw ctx.error(cardDeclined, { code: e.code }); throw e }`. Never return error objects or throw plain `Error` for expected cases. For independent commits, run a function per row inside `try`/`catch`, outside an encompassing transaction.
10. **Need the result? `run` it. Just a consequence? `emit`** and let a listener in the owning module react.
11. **A listener that wants only some events says so with `when: (payload) => boolean`** (sync, from the parsed payload only); the others get no job. The emitter never filters for its listeners. For jobs that must run one at a time in order (a conversation's messages), use `key: (p) => p.conversationId` (`inProcess()`, `databaseQueue()`, `outbox(...)`; never with `unique`). For latest-state work ("X changed, recompute X"), `unique: (p) => p.productId` with a delay on a jobs table drops events while one job waits: read current state. Its values are shared by every account: put the `accountId` in when the id alone isn't unique across accounts, `` `${p.accountId}:${p.number}` ``. `timeout: 30_000` stops a try, aborts `ctx.signal` and refuses every new call on `ctx` (`run`, `emit`, `schedule`...); it can't stop code already running. Pass the signal to `fetch` and AI calls. To undo or flag work after the last try, use `async failed(ctx, payload, error) { await ctx.run(orders.flagReceipt, { orderId: payload.orderId }) }` (crons: `failed(ctx, error)`), not a branch in `onError`. Slow work goes in a queue: `jobs: { queues: ["mail", "reports"] }`, `queue: "reports"` on the definition or scheduled call, and `work(registry, { queues: ["mail", "reports", "default"] })`, first queue first: every declared queue needs a worker that takes it (Cloudflare: `cloudflareQueue({ default: env.JOBS, reports: env.REPORTS })`).
12. **Listeners must be idempotent.** Use `ctx.event.id` per listener as a deduplication key (listeners of one event share it). Await `ctx.emit` for `{ id, name, payload, occurredAt }`; a row in the same transaction can carry `event.id`. Stored events are typed `EventOf<typeof registry>`, or checked with the event's own schema (`z.object({ name: z.literal("tasks.escalated"), data: tasks.escalated.payload })`); old payloads are the app's to upgrade. Listeners run with the emitter's scope, rebuilt by `jobs.scope.load` if set. To replace it on purpose, pass the whole scope: `ctx.run(fn, input, { scope: systemScope })`. For work belonging to the account rather than the emitter, the listener declares `scope: (p) => ({ kind: "system", job: "agents.wake", actor: null, accountId: p.accountId })` from the parsed payload, like `key`. The emitter gets `accountId` from `ctx.scope`, never from input. Declare a system scope on the listener instead of a function that only emits as the system.
13. **Time** comes from `ctx.now()`, never `new Date()`, so tests can freeze it.
14. **Use separate `export const`s**, not functions nested in an object. Name them by verb within the module (`bookings.confirm`, not `bookings.confirmBooking`). Names are unique per module. Renaming a listener, event or function that queued jobs may still reference? Keep its id: `listener({ id: "oldName", ... })`. Put one sentence of JSDoc above each (`/** Cancel a booking and free its dates */`): editors show it on hover, and `logic-sdk list` prints it.
15. **Use method bodies and blank lines between steps.** Write `async handler(ctx, input) { ... }` (also for listeners, crons, workflows and `failed`), with a blank line after multi-line statements and blocks, before the final return when it follows other statements, and between top-level definitions. **`ctx` comes first in handlers:** `handler(ctx, input)` in functions, `handler(ctx, payload)` in listeners. A function that takes nothing leaves out `input`: `handler(ctx)`, called as `run(fn)`. An edge that validates before calling reuses the function's schema (`properties.update.input.pick({ name: true })`), not one the module exports, and passes `run` what it received, or the parsed value while it's still valid input (TypeScript refuses one a transform changed, `'' → null`); an edge that speaks differently (a filter's `"all"`) has its own schema and translates into the function's input. Types by name: `Input<typeof fn>` / `Output<typeof fn>` (schemas too), `CallerOf<typeof registry>`, `AppErrorOf<typeof registry>`, `EventOf<typeof registry>`.
16. **Settings come from `ctx.config`**, never from env inside a module. Declare its shape in `init<Config>()` (`config: { orders: { maxItems: number } }`), fill it from your env at the entry (`createRegistry({ config })`), and read it in any function: `ctx.config.orders.maxItems`. Plain data only. Clients built from secrets go in `services`. Outside modules (the entry, routes, scripts), read env however you like.
17. **Listeners that must not be lost run through a durable jobs adapter,** set once in `src/logic/registry.ts`: `const database = drizzleAdapter(db)` from `logic-sdk/drizzle/pg` (SQLite: `drizzleAdapter(() => drizzle("app.db"))` from `logic-sdk/drizzle/sqlite`), then `createRegistry({ database: { adapter: database }, jobs: { adapter: databaseQueue(), scope: { store, load } } })`. Export `jobsTable` and `cronRunsTable` from the schema. Sweep from a cron trigger, or run `work(registry)` from `logic-sdk/node` in the Node or Bun entry: workers take their queues, and those requests answer first. Use `databaseQueue({ runIn: "worker" })` and `work(registry, { concurrency })` in worker processes for slow jobs. Use `outbox(cloudflareQueue(env.JOBS))` for another queue: every job stays a row and the queue carries signals. A queue alone can lose jobs on a crash. `store(scope)` saves ids; `load(ctx, saved)` rebuilds the scope with today's roles through `ctx.db`, never the app's global db (`null` discards it). Keep the system variant in both. Adapters that keep jobs need `load`. One try by default; add `attempts: 5` when safe, `delay: 60_000` to run later (`inProcess()` holds nothing and tries once). App errors retry only on conflict by default; unexpected errors retry while attempts remain. Listeners and crons can set `retry: (e) => stock.locked.is(e)`.
18. **Scheduled work is a `cron`,** a listener for the clock: `cron({ schedule: "0 9 * * MON", scope: { kind: "system", job: "reports.weekly", actor: null }, async handler(ctx) { await ctx.run(fn) } })`. Use a system variant of the app's own `Scope`, never a fake user; policies grant it explicitly (`staffOrSystem`). Keep that variant in `store` and `load`. Five-field strings only, `timezone` when it isn't UTC. The handler gets `ctx.cron` (`scheduledAt`, `attempt`) and scope typed as declared. Name it after its work (`sendDigest`) or when it runs (`nightly`). A retry reruns the whole handler: make it idempotent and put all-or-nothing work in one transaction. `meta` like a listener's. On Node, `work(registry)` ticks it (`await stop()` on SIGTERM); on Cloudflare, `handleScheduled` from a `"* * * * *"` trigger (weekdays as names in `wrangler.jsonc`: Cloudflare counts Sunday as 1). Test with `t.jobs.tick(at)` or `t.jobs.perform(cron, { at })`.
19. **Work for later is `ctx.schedule(fn, input, { at } | { delay })`,** from any function, listener or cron. Await it with `{ db: tx }` inside a transaction. It resolves to nothing; there's no cancel: your row is the truth. Check the reason still holds in the same transaction as the effect (`update ... where status = 'confirmed' and reminder_sent_at is null returning id`). Make it idempotent, one try by default. `replace: true` replaces a waiting call with the same function and input, whatever its scope; keep input to ids, unique across accounts. Pass the whole scope to run as someone else. A delay needs an adapter that holds jobs; a queue alone can have a delay limit. Replacement needs a jobs table or equivalent capability. Tests read `t.jobs.scheduled` and use `t.jobs.drain({ until })`.
20. **Failed jobs and run-now are for operators,** outside functions, in scripts and staff routes you guard with your own policy: `registry.jobs.failed({ source: "emails.send", scope: { accountId }, cursor })` (newest first; `scope` matches what `store` saved), then `retry(id)` or `forget(id)` each (`cloudflareQueue` alone keeps them in `jobs: { failed: failedJobs() }`); `registry.jobs.invoke(orders.sendDigest)` runs a cron now (`{ at }` for a missed minute). A user never retries a job: what they want again is a function that checks your row and emits again.

## Workflows

Use a workflow for ordered steps that must continue after a pause or restart. Use a listener for an independent response to an event. Use a cron for work on a schedule.

1. Export `workflow({ input, waits, async handler(ctx, input) { ... } })` from the module.
2. Export each function that the workflow runs.
3. Export `workflowRunsTable`, `workflowStepsTable` and `workflowInboxTable` from your schema, next to `jobsTable`. Import them from `logic-sdk/drizzle/pg` or `logic-sdk/drizzle/sqlite`.
4. Use `databaseQueue()` or `outbox(cloudflareQueue(env.JOBS))` with `jobs.scope.load`.

In a function, start with `ctx.start(awaitPayment, input, { runId })`. A `runId` is unique per workflow across all accounts: use a uuid row id, or put the `accountId` in it. Pass `scope` in the options to replace the caller's whole scope. A duplicate start with the same input keeps the first scope. Resume with `ctx.resume(awaitPayment, runId, { wait: "paid", value: { chargeId } })`. Cancel with `ctx.cancel(awaitPayment, runId)`. Guard each call with the app's policy and record rules. Pass `{ db: tx }` to all three inside a transaction. Without a passed or inherited database they open a transaction of their own.
A step's `ctx.signal` aborts when the worker detects cancellation. Pass it to `fetch`.

Each turn starts the handler from the first line. Replay uses recorded results and errors. Await each step before the next one.
A turn starts no new step after 10 minutes. The run continues in a new turn with a fresh lease. On Workers, one invocation still ends at the platform limit.

- **Run a step.** `ctx.step(fn, input, { attempts, step, unstableInput })`. Default: 3 tries in total. App errors retry only on conflict. `step` names the call. `unstableInput: true` allows input to change on replay. A function opens its own transaction for writes.
- **Make steps safe to run twice, like listeners.** A step can run again after its function committed. Check your own row in the transaction and stop if already done. For providers, pass `ctx.stepId` as the idempotency key. Only the step's own function gets it. It stays the same across retries. Use `attempts: 1` for a provider without a key. A crash on the last try can end in `unknownOutcome`. Check the provider before retrying.
- **Between steps.** The workflow's own ctx has no database. Use steps for live reads, time, random values and effects. Use recorded results for decisions. A workflow's input, its steps' results and its output are plain JSON: return a time as an ISO string, never a `Date` or a row that holds one.

Use `ctx.sleep({ delay: 60_000 })` to sleep for one minute. Use `ctx.sleep({ at })` for a date. Declare a schema for each wait in `waits`. Use `ctx.wait("paid", { timeout: 60 * 60 * 1000 })` to allow one hour. A timed wait also returns `null`; an untimed wait returns the parsed value.

Read the run with `registry.workflows.get(awaitPayment, runId)`. Guard operator calls with an app policy. Use `registry.workflows.retry(awaitPayment, runId)` only after you fix the cause of failure. Use `registry.workflows.cancel(awaitPayment, runId)` to end a run. Use `registry.workflows.prune({ before })` to remove old done and cancelled runs.

After you delete a workflow, read or cancel its open runs by its ID: `registry.workflows.cancel("bookings.awaitPayment", runId)`.

Keep a worker on the `"default"` queue. Use `work(registry)` on Node or Bun. Use a Cron Trigger with `handleScheduled` on Workers. The sweep advances sleeps, wait deadlines, and retries. It also recovers lost wakes and expired leases.

## Tests

```ts
const mailer = memoryMailer();

const t = createTestRegistry(registry, {
  services: { mailer }, // the ones this test uses; any other throws when touched, naming it
  now: new Date("2026-07-01T10:00:00Z"),
  config: { orders: { maxItems: 1 } }, // any part of config; merged over the registry's
});

beforeEach(async () => {
  mailer.sent.length = 0; // fresh memory services per test
  await t.begin(); // each test in a transaction that's rolled back
});

afterEach(() => t.rollback());

test("cancel frees the dates", async () => {
  const agent = t.as(scopeAs("agent"));
  // arrange with real functions (inserts only to test database constraints directly)
  // act: await agent.run(bookings.cancel, { bookingId })
  // assert on rows (t.db), t.events, and memory services
});
```

- Use the real database. Don't mock modules. Each function's transaction is a savepoint in the test's. With a jobs table, `t.events` and the listeners see only what wasn't rolled back. On Postgres a failed statement outside a savepoint aborts the test's transaction. If you must simulate a failure elsewhere: `t.stub(availability.hold, async () => { throw … })`.
- Services are the test's own, never the registry's: pass the ones it uses (`{ ...testServices, llm: () => model }` for a shared set). A service you didn't pass throws when touched, naming it.
- A failing listener makes `run` throw in tests. `createTestRegistry(registry, { jobs: "manual" })` keeps jobs in `t.jobs.queued` to test one module alone; `t.jobs.drain()` runs them, `t.jobs.perform(listener, payload, { scope })` runs one (no `{ scope }` for a listener that declares its own).
- Use `t.jobs.drain({ until })` to advance a workflow. Inspect the run with `t.registry.workflows.get(awaitPayment, runId)`. Use `t.stub(fn, impl)` to replace a step.
- Test the deny path: another account's id is `not_found`, a caller who fails `authorize` or `can*` is `forbidden`.

## Done means

`tsc` passes and the tests pass. Every new function that writes has a test for its main rule. Enable type-aware linting and `typescript/no-floating-promises` in Oxlint (`@typescript-eslint/no-floating-promises` in typescript-eslint), with `checkThenables: true` for ORM calls.

Before changing a function, look it up: `logic-sdk show bookings.confirm --json` gives its schemas, policy, record checks, what it runs and emits, and who calls it. `logic-sdk graph --module bookings` shows a module's connections.
