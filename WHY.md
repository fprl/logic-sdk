# Why logic-sdk

What you get, what you'd otherwise hand-roll, and what you give up. Each item is marked:

- **✅ shipped:** in the code and tested
- **🛠 planned:** in ROADMAP.md, not built yet

## 1. Convention over configuration, without the magic

Rails' superpower was that anyone could open any app and know where things go. This gives TypeScript that for your business logic.

- ✅ **A clear home for every module.** In the recommended layout, look in `src/logic/` for its file or folder. You can see what is public from its exports.
- ✅ **Registration is automatic.** Export a listener and it's live. Add a module with one line in `createRegistry`. There's no route table, job list or listener array to keep in sync.
- ✅ **Explicit instead of callbacks.** A function shows everything it does in its body (`transaction`, `run`, `emit`). There are no `after_save` hooks firing from somewhere else.
- 🛠 `logic-sdk init` scaffolds `src/logic/init.ts`, `src/logic/registry.ts`, the lint config and a managed block in your AGENTS.md that points agents at the skill.

*Instead you'd:* hold a team discussion per project about "services vs use-cases vs actions", and get a different answer each time.

## 2. Correct by default

The bugs every hand-rolled service layer eventually ships, with transaction boundaries explicit in the code:

- ✅ **One transaction across modules.** Open it with `ctx.db.transaction` and pass `{ db: tx }` to nested calls.
- ✅ **Savepoints for caught failures.** Open a savepoint with `tx.transaction` for the part that must roll back on failure.
- ✅ **Listeners run only for committed jobs with a jobs table.** No email for a booking whose event rolls back with it.
- ✅ **Job delivery failures never fail the caller.** Listener, jobs adapter, `waitUntil` and `onError` failures are all reported.
- ✅ **Side effects that depend on a write.** Emit an event, then use a listener for the Stripe call or email that depends on the write.

*Instead you'd:* keep an array of events and scheduled calls, pass it across modules, and remember how rollback affects it in every PR.

## 3. Secure by default

- ✅ **Private by default, published on purpose.** `authorize: staff` says who may call a function. Nothing is reachable from outside until you publish it: your oRPC router and your agent's tools refuse a function without `authorize`, and your own routes are your code, calling functions that have one. The API surface is in files you review.
- ✅ **Policies are written once and narrow types.** A `staff` function gets a non-null `scope.actor`, because its policy runs on every call, nested ones too.
- ✅ **Record rules the Rails way.** Load with the account ID, then raise 404 for a missing record or 403 for a failed sync `can*` check. Reuse the predicate for UI flags. The CLI shows the `can*` checks each function uses.
- ✅ **Scope is explicit and typed:** actor, tenant, locale. Require `accountId` in helpers that read or change account-owned rows.
- ✅ **Acting as someone else is explicit, per call, and visible:** `ctx.run(fn, input, { scope: { actor } })`. Checks see the new scope, and `logic-sdk show` lists the change on that run.

## 4. Testing without mocks

- ✅ **Real database, and each test is a transaction that's always rolled back.** Tests are fast, isolated and need no cleanup.
- ✅ **Every transaction inside a test is a savepoint**, so a failing transaction rolls back only its own writes, as in production.
- ✅ **`t.events`** records the events. With a jobs table, events from a rolled-back transaction disappear. Assert on what happened instead of querying a job table.
- ✅ **`{ jobs: "manual" }`** tests one module in isolation, like Oban's manual mode: jobs wait in `t.jobs.queued` until `drain()`. By default listeners run inline, and a failing one fails the test.
- ✅ **Services are injected.** Pass `memoryMailer()` or a scripted LLM per test instead of spying on modules.
- ✅ **`t.stub(fn, impl)`** replaces one function by identity, for example to simulate another module failing.
- ✅ **Time is frozen** via `ctx.now()`.

*Instead you'd:* write per-job fixtures to find and perform queued work, spy on modules, and isolate tests with random ids.

## 5. Change stacks without touching your logic

- ✅ **Modules never import a framework.** Moving SvelteKit → Hono → Next means rewriting edge files only.
- ✅ **Runs on Node, Bun and Cloudflare Workers.** No `node:` imports, no AsyncLocalStorage.
- ✅ **Adapters:** fetch handler, oRPC v2 (typed client, OpenAPI and MCP through oRPC).
- ✅ **Database adapter seam:** Drizzle today.
- ✅ **Jobs adapters:** in-process, your Postgres as the queue, Cloudflare Queues (alone or behind an outbox), with a worker for Node, and no changes to functions or listeners.

## 6. One way to call your logic, from anywhere

- ✅ **`registry.as(scope).run(fn, input)`** is the same call from HTTP, RPC, a cron job, a script, a test or a webhook.
- ✅ **The same validation, authorization, transactions and events apply** on every path.
- ✅ **`toAITool(caller, fn)`:** an AI agent calls the same functions with the same rules, and only the ones you give it.

## 7. Observable

- ✅ **`wrap(call, next)`** sees every call, including denied and invalid ones, with id, kind, depth and scope. One hook covers logging, tracing, metrics and audit.
- ✅ **`logic-sdk graph`** prints who runs what and which events reach which listeners.

## 8. Errors that mean something

- ✅ **One `AppError`** with `kind` (`invalid`, `rejected`, `forbidden`, `not_found`, `conflict`, `unauthenticated`) and a namespaced `code`. Integrations map kinds to HTTP statuses.
- ✅ **Unexpected errors become 500s** without leaking details. Invalid output or event payloads are treated as bugs, not 400s.

## 9. Built for AI-written code

- ✅ **Uniform shape, a one-sentence JSDoc on every function, an agent skill.** An agent can't invent a new architecture per feature.
- ✅ **The agent skill ships in the package:** open a transaction for every write, use its `tx` for database work, and pass `{ db: tx }` to each nested operation. The agent writes the code and the types check the call shapes.

## What you give up

- **Drizzle is the only adapter shipped so far.** You write your queries in your ORM; the lib never generates SQL for your application's data. It needs an interactive transaction for workflows and stored jobs, and nested transactions (savepoints) for tests. Jobs in a table need a SQL adapter. Kysely, and Prisma since 7.5 (nested savepoints), are short adapters. Drivers without interactive transactions (D1, HTTP drivers) can't work.
- **`ctx.run(fn, input)` to cross modules.** This is the same as Convex's `ctx.runMutation(internal.x.y, args)`. Inside a module, plain helpers receive the values they need, including the database. Use `ctx.run` to run a function with its policy and validation. Inside a transaction, pass `{ db: tx }`.
- **Listeners run in-process by default**, like Laravel's sync listeners or Rails `after_commit` callbacks. If the process dies during a listener (a deploy, OOM, a serverless timeout), that work is lost. For work that matters, `databaseQueue()` writes each job in your transaction and retries it (`attempts` on the listener), with no changes to functions or listeners. On Node, `work(registry)` runs them.
- **You own your transaction boundaries.** On Postgres, forgetting `{ db: tx }` can leave a nested write or event behind after rollback, with no SDK error. The SDK does not retry deadlocks or refuse a database handle used after its transaction ends. With a bare queue, a caught rollback can still deliver jobs.
- **It's the business-logic layer only.** It owns your business rules, events and jobs. Your functions own their transactions. It doesn't do HTTP routing, sessions and login, schema and migrations, or UI: you bring Hono or SvelteKit, Better Auth, Drizzle. Same idea as the AI SDK, which doesn't render your chat UI.
