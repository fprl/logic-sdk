---
name: logic-sdk
description: Write and change business logic with logic-sdk (queries, mutations, actions, events, listeners, policies, modules, tests). Use when adding a module or function, wiring createRegistry, writing authorize policies or can* checks, emitting events, or testing with createTestRegistry.
---

# Business logic with logic-sdk

Follow this exactly. Every module looks the same.

**All durations are in milliseconds. Times you pass are `Date` objects. Times the API returns are ISO strings.**

## Where things go

```
src/
  logic.ts       export const { query, mutation, action, event, listener, cron, createRegistry } = init<Config>();   // Config's db: DrizzleDb, so queries can't write (with relations: DrizzleDb<DrizzlePgDatabase<typeof relations>>)
  policies.ts    Scope type and policies: sync type guards over scope (anyone, member, admin)
  registry.ts    createRegistry({ modules: { bookings, ... } })   // only what this init() defined: another's is a type error
  rpc.ts         export const router = { bookings: { confirm: toORPCProcedure(bookings.confirm) } }   // the API: only what's listed is reachable
  <module>/
    index.ts       export * from each public file below. Other modules import ONLY this.
    queries.ts     query({...})     reads
    mutations.ts   mutation({...})  writes, one transaction (no nested ctx.db.transaction: its events would escape a rollback)
    actions.ts     action({...})    network calls: payments, email, AI, webhooks out
    events.ts      event({...})     things that happened
    errors.ts      error({...})     what it refuses: one export each, code "<module>.<export>"
    listeners.ts   listener({...})  reacting to OTHER modules' events
    data.ts        private: helpers taking ctx (findBooking(ctx, id)), can* record checks, and private functions two files share. The index never re-exports it; other modules never import it.
    schema.ts      tables this module owns. Other modules never read them.
    <module>.test.ts
```

New module: create the folder, then add one line to `createRegistry({ modules })` in `src/registry.ts`.

An app on several hosts keeps these files in `src/logic/`, with `init.ts` in place of `logic.ts` and `modules.ts` (`export const modules = { bookings, ... }`) in place of `registry.ts`. Each host builds its own registry from `modules` in its own file, such as `src/shop/node.ts` (see `examples/shop`).

## Writing a function

```ts
// policies.ts
export type SystemScope = { kind: "system"; job: string; actor: null; accountId?: string };
export type Scope = SignedOutScope | MemberScope | SystemScope;        // a union, so guards narrow it
export const anyone = () => true;
export const member = (s: Scope): s is MemberScope => s.actor !== null;
export const admin = (s: Scope): s is AdminScope => s.actor?.role === "admin";

// bookings/errors.ts
export const alreadyCancelled = error();                                  // kind "rejected"; details and message optional

// bookings/data.ts
export const canCancel = (actor: Actor, b: BookingRow) => actor.role === "admin" || b.createdBy === actor.id;

// bookings/mutations.ts
/** Cancel a booking and free its dates */
export const cancel = mutation({
  input: z.object({ bookingId: z.uuid() }),
  output: Booking,                                         // what callers may see: unknown fields stripped
  authorize: member,                                       // who may call it, on every call; narrows ctx.scope
  async handler(ctx, input) {
    const b = await findBooking(ctx, input.bookingId);     // account-scoped: other accounts' ids are 404
    if (!canCancel(ctx.scope.actor, b)) throw ctx.error.deny();              // 403
    if (b.status === "cancelled") throw ctx.error(alreadyCancelled);       // code "bookings.alreadyCancelled"
    await ctx.run(availability.release, { sourceId: b.id }); // other module: through its index, with run()
    const updated = await setStatus(ctx, b.id, "cancelled");  // same module: a plain helper
    ctx.emit(cancelled, { bookingId: b.id });
    return updated;
  },
});
```

## Rules

1. **Pick the kind by what it touches.** Only reads: `query`. Writes to our database: `mutation`. Talks to the network: `action`. Reacts to another module: `listener`.
2. **Never put side effects in a mutation or query.** No email, HTTP or payments. They don't have `services` on purpose. Emit an event and react in a listener, or write an action that runs the mutation. Await everything a mutation starts: once it returns, its `ctx` throws (`ctx.db`, `emit`, `schedule`, `run`), so a `setTimeout` or a promise it doesn't await fails instead of writing outside the transaction.
3. **Call other modules only with `run(otherModule.fn, input)`.** Import them as `import * as availability from "../availability"`. Never import their `data.ts` or `schema.ts`, from a module or from routes and pages.
4. **Within a module, use helpers.** Shared logic is a plain function in `data.ts` taking `ctx`. `ctx.run` your own module's function only when you want its `authorize`, validation and tracing. When an action must write, define the mutation in the action's own file without `export` and `ctx.run` it: nothing outside the file can reach it, so nothing can skip the action's checks. When two files need the same one, put it in `data.ts`, never in `mutations.ts`: exporting it from there for the other file makes `export * from "./mutations"` publish it. A private function can't be scheduled, published or run from a test: test it through the action (or the listener or cron whose handler runs it).
5. **Always filter by `ctx.scope.accountId`** in `data.ts` helpers, writes included. Loading helpers throw `ctx.error.notFound()`. Scope is who and where (actor, account, locale); input is what.
6. **Authorize every function a user, client or AI tool may call.** `authorize: member` (a policy from `policies.ts`) says who may call it: sync, reads only scope, runs on every call including nested ones. Publish a function by listing it in `src/rpc.ts` (`toORPCProcedure(fn)`) or an agent's tools (`toAITool(caller, fn)`); both refuse one without `authorize`. In a listener, cron or action, the ctx is the caller (`toAITool(ctx, fn)`; a helper that takes either is typed `CallerLike<Scope>`): to act as an agent, run an action with the agent's scope (`ctx.run(respond, input, { scope: agentScope })`) and build its tools there, never a hand-made `Caller`. Other AI SDK options spread on: `{ ...toAITool(ctx, fn), toModelOutput }`. A hand-written route or Server Action can `caller.run` anything, nothing stops it: only call functions that have `authorize` from them. A library's callback with nobody signed in (an auth library's reset email, a payment webhook) checks its proof (the token, the signature), then runs an internal function with the signed-out scope and the identity as input; that function emits, and a listener does the effect. Never a system scope from a request. Give published functions an `output` so nothing unintended leaves.
7. **Record rules are `can*` predicates.** Load through a scoped helper, then `if (!canX(ctx.scope.actor, record)) throw ctx.error.deny();`. `can*` is sync, its result is always used, and the same predicate feeds UI flags in list queries: `can: { cancel: canCancel(actor, b) }`. A rule that must hold at commit goes in the write's `WHERE` or a `FOR UPDATE` re-select.
8. **Errors are defined, then raised.** In `errors.ts`, one export per refusal: `export const minNights = error({ details: z.object({ min: z.number() }), message: "Stay at least $min nights" })` (code `"<module>.<export>"`; `kind` defaults to `"rejected"`, a rule said no, `"conflict"` when someone got there first; `details` checked when raised, and only what it keeps leaves; `$name` in `message` takes that detail, or compute it with `` message: (d) => `At least ${d.min} nights` ``, and without one it's a plain sentence for its kind ("Not found"), never the code; `id` keeps the code when you rename the export). Export it from the index, like an event. Raise your own module's with `throw ctx.error(minNights, { min: 3 })`; `ctx.error.notFound()` and `ctx.error.deny()` are built in. Never raise another module's error: `ctx.run` its function and let it refuse. Check one with `minNights.is(e)`, which types its details. At the edge, handle the ones that need a place of their own with `const r = await caller.try(fn, input); if (!r.ok) switch (r.error.code) { case "bookings.minNights": …; default: throw r.error }` (typed by code, built-ins checked against your names; always end with `default: throw r.error`, or an unhandled refusal is lost; a helper that switches takes `AppErrorOf<typeof registry>`); leave the rest to the error handler, which answers with the error's status and `message`. Translate a service's errors (Stripe) where you call it, in an action: `catch (e) { if (e instanceof StripeCardError) throw ctx.error(cardDeclined, { code: e.code }); throw e }`. Never return error objects; never throw plain `Error` for expected cases. Catch only in actions; in a mutation, catch only to rethrow your own error: nested mutations share the caller's transaction, so a caught failure fails the commit with an error naming both. Work over many rows where each must commit or fail alone (a cron over every account) `ctx.run`s the mutation per row inside `try`/`catch`, from a cron's handler or an action: never from a mutation.
9. **Need the result? `run` it. Just a consequence? `emit`** and let the owning module react in its `listeners.ts`.
10. **A listener that wants only some events says so with `when: (payload) => boolean`** (sync, from the payload only), instead of returning early in its handler: the others get no job. The emitter never filters for its listeners. When jobs for the same thing must not overlap and must keep their order (a conversation's messages), give it `key: (p) => p.conversationId` (on `inProcess()`, `databaseQueue()` and `outbox(...)`; refused on `cloudflareQueue` alone; never with `unique` on the same listener). When only the latest state matters ("X changed, recompute X"), `unique: (p) => p.productId` with a `delay` drops the events that arrive while one job waits: its handler must read current state, never the payload's data. `timeout: 30_000` stops a try that hangs. Pass `ctx.signal` to `fetch` and AI calls. To undo or flag what a listener started once its last try failed, give it `failed: async (ctx, payload, error) => { await ctx.run(orders.flagReceipt, { orderId: payload.orderId }) }` (crons: `failed(ctx, error)`), not a branch in `onError`. Slow work that must not delay the rest goes in a queue: `jobs: { queues: ["mail", "reports"] }` once, `queue: "reports"` on the listener, cron or `ctx.schedule`, and `work(registry, { queues: ["mail", "default"] })` per worker, first queue first (Cloudflare: `cloudflareQueue({ default: env.JOBS, reports: env.REPORTS })`).
11. **Listeners must be idempotent** (record `ctx.event.id` per listener, since listeners of one event share it, and skip it if seen, when a repeat would charge or email twice). `ctx.emit` returns the event it queued (`{ id, name, payload, occurredAt }`): a row written in the same mutation can carry `event.id`, the id listeners see as `ctx.event.id`, and a row that stores the event is typed `EventOf<typeof registry>` (not checked on read: old payloads are the app's to upgrade), or checked with the event's own schema (`z.object({ name: z.literal("tasks.escalated"), data: tasks.escalated.payload })`), never a copy of it. They run with the emitter's scope (or the one `jobs.scope.load` rebuilds, when the app sets it), so they run internal functions. To act as someone else on purpose, pass the whole scope for that call: `ctx.run(fn, input, { scope: { kind: "system", job: "tasks.prepareStay", actor: null, accountId: ctx.scope.accountId } })`. It's never merged, so it's always one of your scope's variants. For work that belongs to the account, not to the person who emitted (it must run after they leave, or it calls system-only functions), the listener declares who runs: `scope: (p) => ({ kind: "system", job: "agents.wake", actor: null, accountId: p.accountId })`, from the payload, like `key`. The emitter puts the `accountId` in the event from its own `ctx.scope`, never from `input`. Never a mutation that only emits as the system.
12. **Time** comes from `ctx.now()`, never `new Date()`, so tests can freeze it.
13. **Use separate `export const`s**, not functions nested in an object. Name them by verb within the module (`bookings.confirm`, not `bookings.confirmBooking`). Names are unique per module. Renaming a listener, event or function that queued jobs may still reference? Keep its id: `listener({ id: "oldName", ... })`. Put one sentence of JSDoc above each (`/** Cancel a booking and free its dates */`): editors show it on hover, and `logic-sdk list` prints it.
14. **`ctx` comes first, everywhere:** `handler(ctx, input)` in functions, `handler(ctx, payload)` in listeners, helpers `findBooking(ctx, id)`. A function that takes nothing leaves out `input`: `handler(ctx)`, called as `run(fn)`. An edge that validates before calling reuses the function's schema (`properties.update.input.pick({ name: true })`), not one the module exports, and passes `run` what it received, or the parsed value while it's still valid input (TypeScript refuses one a transform changed, `'' → null`); an edge that speaks differently (a filter's `"all"`) has its own schema and translates into the function's input. Types by name: `Input<typeof fn>` / `Output<typeof fn>` (schemas too), `CallerOf<typeof registry>`, `AppErrorOf<typeof registry>`, `EventOf<typeof registry>`.
15. **Settings come from `ctx.config`**, never from env inside a module. Declare its shape in `init<Config>()` (`config: { orders: { maxItems: number } }`), fill it from your env at the entry (`createRegistry({ config })`), and read it in any function: `ctx.config.orders.maxItems`. Plain data only. Clients built from secrets go in `services`. Outside modules (the entry, routes, scripts), read env however you like.
16. **Listeners that must not be lost run through a durable jobs adapter,** set once in `registry.ts`: `const database = drizzleAdapter(db)` from `logic-sdk/drizzle/pg` (SQLite: `drizzleAdapter(() => drizzle("app.db"))` from `logic-sdk/drizzle/sqlite`, the function, not a connection), then `createRegistry({ database: { adapter: database }, jobs: { adapter: databaseQueue(), scope: { store, load } } })` (your database is the queue; export `jobsTable` from the schema and sweep from a cron trigger, or on Node and Bun run `work(registry)` from `logic-sdk/node` in the server's entry: it takes the jobs requests commit, so they answer first, and never pass `waitUntil` there; with slow jobs, `databaseQueue({ runIn: "worker" })` and `work(registry, { concurrency })` in worker processes, so web requests only write rows), `outbox(cloudflareQueue(env.JOBS))` when another queue runs them (every job stays a row and the queue carries signals; `cloudflareQueue` alone works too, and can lose a job on a crash). `store(scope)` saves ids, `load(ctx, saved)` rebuilds the scope when the job runs, with today's roles, reading through `ctx.db` like a query, never the app's global `db` (tests can't see it; `null` discards it: check membership there). `createRegistry` requires `load` with every adapter but `inProcess()`; keep a system scope's `kind` and `job` in both. Never pass a jobs adapter per module, and never enqueue background work by hand from a mutation: `emit` an event. A listener tries once; give it `attempts: 5` when retrying is safe (`inProcess()` refuses attempts above 1: it runs each job once), and `delay: 60_000` to run it later. Which of your app's errors are worth another try is the job's call: by default only a `conflict` (anything unexpected always retries); a listener or cron that knows better says `retry: (e) => stock.locked.is(e)`.
17. **Scheduled work is a `cron`,** a listener for the clock, exported from the module: `cron({ schedule: "0 9 * * MON", scope: { kind: "system", job: "reports.weekly", actor: null }, async handler(ctx) { await ctx.run(fn) } })`, where `scope` is a system variant of the app's own `Scope` (`{ kind: "system", job, actor: null }`, plus `accountId` when it acts for one account; never built from a request; the library defines no scope fields) and policies grant it explicitly (`staffOrSystem`), never a fake user. With `jobs.scope`, `store` and `load` must keep the system variant (its `kind` and `job`): what a cron emits or schedules is stored like anything else. Five-field strings only (weekdays as names: Cloudflare numbers them from Sunday = 1), `timezone` when it isn't UTC. The handler gets an action's ctx plus `ctx.cron` (`scheduledAt`: the minute the run is for; `attempt`), and `ctx.scope` typed as the declared scope; every `ctx.run` checks that function's policy against it. Name a cron after its work, like a listener (`sendDigest`); one that runs shared work, after when it runs (`nightly`). A retry reruns the whole handler: make it idempotent, and put all-or-nothing work in one `ctx.run(mutation)`. `meta` like a listener's. On Node, `work(registry)` from `logic-sdk/node` ticks them (`await stop()` on SIGTERM); on Cloudflare, `handleScheduled` from a `"* * * * *"` trigger (weekdays as names in `wrangler.jsonc`: Cloudflare counts Sunday as 1). Test with `t.jobs.tick(at)` (every cron due that minute) or `t.jobs.perform(cron, { at })` (that one, due or not).
18. **Work for later is `ctx.schedule(fn, input, { at } | { delay })`,** from a mutation only, so it commits with it (actions and listeners run a mutation that schedules). It returns nothing, and there's no cancel: your row is the truth. Cancelling a booking writes `status: "cancelled"`, and the function checks its reason when it runs, in the same transaction as its effect (`update ... where status = 'confirmed' and reminder_sent_at is null returning id`; nothing returned, so `return`). Like a cron's, it can run twice, mutations included, so make it idempotent (a unique key and `onConflictDoNothing()`). One try by default: add `attempts: 3` for an action that calls an API. When what it's for can change (a booking's dates), pass `replace: true`: a newer call to the same function with the same input replaces the waiting one, so it doesn't run twice. Keep the input to ids (`{ bookingId }`), so it names one thing. To run it as someone else, pass the whole scope: `{ at, scope: { kind: "system", job: "tasks.wake", actor: null, accountId } }`. It needs `jobs: { adapter: databaseQueue(), scope: { store, load } }` or an `outbox` (rule 16); tests read `t.jobs.scheduled` and run it with `t.jobs.drain({ until })`.
19. **Failed jobs and run-now are for operators,** outside functions, in scripts and staff routes you guard with your own policy: `registry.jobs.failed({ source: "emails.send", scope: { accountId }, cursor })` (newest first; `scope` matches what `store` saved), then `retry(id)` or `forget(id)` each (`cloudflareQueue` alone keeps them in `jobs: { failed: failedJobs() }`); `registry.jobs.invoke(orders.sendDigest)` runs a cron now (`{ at }` for a missed minute). A user never retries a job: what they want again is a mutation that checks your row and emits again.

## Workflows

Use a workflow for ordered steps that must continue after a pause or restart. Use a listener for an independent response to an event. Use a cron for work on a schedule.

1. Export `workflow({ input, waits, async handler(ctx, input) { ... } })` from the module.
2. Export each query, mutation, or action that the workflow calls.
3. Export `workflowRunsTable`, `workflowStepsTable` and `workflowInboxTable` from your schema, next to `jobsTable`. Import them from `logic-sdk/drizzle/pg` or `logic-sdk/drizzle/sqlite`.
4. Use `databaseQueue()` or `outbox(cloudflareQueue(env.JOBS))` with `jobs.scope.load`.

In a mutation, start with `ctx.start(awaitPayment, input, { runId })`. Pass `scope` in the options to replace the caller's whole scope. A duplicate start with the same input keeps the first scope. Resume with `ctx.resume(awaitPayment, runId, { wait: "paid", value: { chargeId } })`. Cancel with `ctx.cancel(awaitPayment, runId)`. Guard each call with the app's policy and record rules.
An action step's `ctx.signal` aborts when the worker detects cancellation. Pass it to `fetch`.

Each turn starts the handler from the first line. Replay uses recorded results and errors. Await each step before the next one.
A turn starts no new `ctx.run` step after 10 minutes. The run continues in a new turn with a fresh lease. On Workers, one invocation still ends at the platform limit.

- **Live reads between steps.** Use a query step for data that can change. Use a step for time and random values.
- **Effects outside steps.** Use `ctx.run(fn, input)` for work with effects. The SDK commits mutation writes and their journal entry in one transaction.
- **Provider calls in mutations.** Use an action step. Give the provider the action's `ctx.stepId` as its idempotency key.

Use `ctx.sleep({ delay: 60_000 })` to sleep for one minute. Use `ctx.sleep({ at })` for a date. Declare a schema for each wait in `waits`. Use `ctx.wait("paid", { timeout: 60 * 60 * 1000 })` to allow one hour. Check for `null` after a timed wait. An untimed wait returns the parsed value.

Read the run with `registry.workflows.get(awaitPayment, runId)`. Guard operator calls with an app policy. Use `registry.workflows.retry(awaitPayment, runId)` only after you fix the cause of failure. Use `registry.workflows.cancel(awaitPayment, runId)` to end a run. Use `registry.workflows.prune({ before })` to remove old done and cancelled runs.

After you delete a workflow, read or cancel its open runs by its ID: `registry.workflows.cancel("bookings.awaitPayment", runId)`.

Keep a worker on the `"default"` queue. Use `work(registry)` on Node or Bun. Use a Cron Trigger with `handleScheduled` on Workers. The sweep advances sleeps, wait deadlines, and retries. It also recovers lost wakes and expired leases.

## Tests

```ts
const mailer = memoryMailer();
const t = createTestRegistry(registry, {
  services: { mailer },                         // the ones this test uses; any other throws when touched, naming it
  now: new Date("2026-07-01T10:00:00Z"),
  config: { orders: { maxItems: 1 } },          // any part of config; merged over the registry's
});
beforeEach(async () => {
  mailer.sent.length = 0;                       // fresh memory services per test
  await t.begin();                              // each test in a transaction that's rolled back
});
afterEach(() => t.rollback());

test("cancel frees the dates", async () => {
  const agent = t.as(scopeAs("agent"));
  // arrange with real functions, not inserts
  // act: await agent.run(bookings.cancel, { bookingId })
  // assert on rows (t.db), t.events, and memory services
});
```

- Use the real database. Don't mock modules. If you must simulate a failure elsewhere: `t.stub(availability.hold, async () => { throw … })`.
- Services are the test's own, never the registry's: pass the ones it uses (`{ ...testServices, llm: () => model }` for a shared set). A service you didn't pass throws when touched, naming it.
- A failing listener makes `run` throw in tests. `createTestRegistry(registry, { jobs: "manual" })` keeps jobs in `t.jobs.queued` to test one module alone; `t.jobs.drain()` runs them, `t.jobs.perform(listener, payload, { scope })` runs one (no `{ scope }` for a listener that declares its own).
- Use `t.jobs.drain({ until })` to advance a workflow. Inspect the run with `t.registry.workflows.get(awaitPayment, runId)`. Use `t.stub(fn, impl)` to replace a step.
- Test the deny path: another account's id is `not_found`, a caller who fails `authorize` or `can*` is `forbidden`.

## Done means

`tsc` passes and the tests pass. Every new mutation has a test for its main rule.

Before changing a function, look it up: `logic-sdk show bookings.confirm --json` gives its schemas, policy, record checks, what it runs and emits, and who calls it. `logic-sdk graph --module bookings` shows a module's connections.
