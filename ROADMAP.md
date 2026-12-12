# Roadmap (Nov 2026)

What's done, what's next, and what's known to be missing. Decisions and their reasons live in DESIGN.md; how Rails, Laravel, Phoenix and the JS platforms do the same things lives in RESEARCH.md.

## Positioning

- **One line:** queries, mutations, actions and events for TypeScript. One shape for every context, enforced, on any framework and runtime.
- **The honest claim:** no TS library we found combines all of these without tying you to a framework (NestJS), its own database (Convex) or a compiler (Wasp):
  - safe nested failures
  - events delivered only after commit
  - an outbox seam
  - a typed scope
  - internal by default
- **Don't claim "unique dooming".** Convex, Effect and Laravel also handle nested failures safely, with sub-transactions or savepoints. Only Rails commits partial writes when a caught error is ignored.
- **Don't headline durability** until 0.5.0 is released and tried in a real app. Lead with the conventions, the test story and AI-legibility.
- **Not Rails.** It's the business-logic layer only. Hono, Drizzle, Better Auth and the rest stay the user's choice.
- **The layer under the framework:** "the Data Access Layer Next.js tells you to write, as a library." Redwood and Blitz died on host coupling.
- **Adoptable one mutation at a time.** No DDD vocabulary in the API or docs.
- **Before publishing the claim,** check DBOS Transact, Effect with `@effect/sql`, and Emmett once more. Closest found so far: noddde, Kumiko, AdonisJS.

## Done

- **API (0.2.0):** `query`/`mutation`/`action`/`on`; `authorize: policy` (sync, scope-only, narrows, runs on every call), and `expose: true` (replaced in 0.5.0 by explicit publishing); record rules as sync `can*` checks in the handler; single-call `init<Config>()`; lazy `on(() => event)`; helpers take `ctx`; `createRegistry({ modules })` and `registry.as(scope)`.
- **Transactions:** the policy check and validation before the transaction opens (policy first); transaction state per attempt; lost races retried (40001/40P01, 3 attempts with jitter).
- **Errors:** `ctx.errors.reject`/`conflict`/`notFound`/`deny`, namespaced per module; `unauthenticated()` in the core; six kinds, no HTTP in core; bad input on a nested call is a bug (500).
- **Contracts:** publishing is explicit (`toORPCProcedure(fn)` in your router, `toAITool(caller, fn)`), and needs `authorize`; `output` strips what leaves; typed `meta` per function, visible in `wrap`.
- **Events:** loop limit 8; `emit` snapshots its payload.
- **Agents:** `toAITool` (`logic-sdk/ai`), one function at a time. The shop's Next.js host gives an assistant two functions as tools.
- **CLI v0.1** (`@logic-sdk/cli`): `list`, `show`, `graph`, `check`, `--json`, read-only. Stricli for commands, jiti to load the app, oxc to read the source, zero-dependency rendering.
- **Node 24 and 26** supported by the packages (CI runs both); the repo develops on 26.
- **Config and run options (0.3.0):** `ctx.config` (declared in `init`, filled at the entry, frozen, overridable per test) and `run(fn, input, { scope, signal })`; the CLI's `env-in-module` rule.
- **`input`/`output`/`handler(ctx, input)` (0.4.0):** names from app-logic libraries, ctx first everywhere, optional `input` and `run(fn)`, events declare `payload`.
- **Unreleased:** `listener({ event: () => placed, meta, handler })` replaces `on(...)`; `description` is gone (JSDoc for humans, `meta.ai.description` for tools); the agent skill ships in the package; `query`/`mutation`/`action` have one typed signature instead of five overloads (clearer errors, same type-check speed).
- **Published:** `logic-sdk` and `@logic-sdk/cli` on npm through trusted publishing from github.com/fprl/logic-sdk.
- **Repo:** Bun workspaces like files-sdk; `bun test` for core; `examples/shop` (one app on Node, Workers and Next.js; its Worker tested in workerd) and `examples/bookings` (six modules; Vitest, PGlite or real Postgres with `DATABASE_URL`, a real race test); docs site on Blume; oxlint repo-wide.

## Before 0.5.0

Agreed with the owner, collected from every conversation up to 2026-11-22. Don't move one to "later" without asking them. An item marked API is shown as code before it's built.

1. **Done ([56](https://github.com/fprl/logic-sdk/pull/56)). The SQL seam for other ORMs (API).** The jobs table written once per database in SQL, behind one `query(client, text, params)` on the database adapter. One shape for every database, `databaseQueue()` (the owner: "api looks good", 2026-11-22). Drizzle keeps its re-exported table, others get `jobsSchema`. One scenario list runs with no ORM and through Drizzle, on PGlite, and on real Postgres with postgres.js in CI. Not tested: real Prisma (its shape only), node-postgres in CI.
2. **Done ([57](https://github.com/fprl/logic-sdk/pull/57)). SQLite, plain (API, approved: `drizzleAdapter(() => drizzle("app.db"), options)`, the adapter opens the connections).** node:sqlite and bun:sqlite on a disk: a connection per transaction, one at a time (WAL, `BEGIN IMMEDIATE`), one reads. `logic-sdk/drizzle/pg` and `logic-sdk/drizzle/sqlite`, same names in both. No Turso, no libsql, no MySQL. Tested on node:sqlite and bun:sqlite, with Node processes racing and killed on one file. Not tested: better-sqlite3.
3. **Done ([47](https://github.com/fprl/logic-sdk/pull/47)). One test suite for every adapter:** commit and rollback, crash, slow job, retry, fence, replace, cron dedupe, concurrent sweepers, on real Postgres. It's the conformance suite "Jobs adapter contract" promises.
4. **Done ([49](https://github.com/fprl/logic-sdk/pull/49)). The examples use jobs:** the shop on each host, with `databaseQueue`, and a queue on Workers. Asked for with the one-app-three-hosts demo.
5. **Moved after 0.5.0 by the owner (2026-11-23): live tests on deployed platforms.** They don't change the API.
6. **Done. A function, listener or cron from another `init` is a type error in `createRegistry`** (it ran with the wrong scope: the shop's policy let an admin scope through, `undefined !== null`).
7. **Done. A job is settled before the jobs it queued run,** as in Laravel (was: marked done only after them, 531 ms against 14 ms now).
8. **Done. pg-boss: a crash on the last try reaches `onError`,** through one spare retry the core fails unrun.
9. **Done ([53](https://github.com/fprl/logic-sdk/pull/53)). Rolling deploys:** a job whose code this process doesn't have uses its attempts, like Laravel.
10. **Done ([59](https://github.com/fprl/logic-sdk/pull/59)). Casts and `!` left in the CLI.** The type cost of per-kind meta is measured and small (DESIGN.md, "Type cost of the setup").
11. **Done (CLI 0.6.9, 2026-11-30): `logic-sdk show` lists every error a function can throw:** its own, nested ones `via` the function that raises them, and the built-ins.
12. **Done ([46](https://github.com/fprl/logic-sdk/pull/46)). Docs that match what ships:** README, installation, WHY, one table of what each adapter guarantees, dedupe wording (the event id, in a record of that listener's own).
13. **Done ([47](https://github.com/fprl/logic-sdk/pull/47), [49](https://github.com/fprl/logic-sdk/pull/49), [59](https://github.com/fprl/logic-sdk/pull/59): real Worker types). Outbox to consumer, tested as one:** `outbox(queue)` through `handleQueue`, the shop's Worker typed with real Worker types and its consumer run in workerd.
14. **Done. The changesets squashed** into one story per package since 0.4.0.
15. **Moved after 0.5.0 by the owner (2026-11-23): try it in a real app.** The owner gave the explicit go to release 0.5.0 without it.

Done, approved by the owner on 2026-11-23: the other-ORM example `satisfies SqlDatabase`; `Dispatcher` and `DeliveryOutcome` renamed `JobsAdapter` and `JobOutcome`; `queueName`, `CALLS_QUEUE`, `internal()` and `Overrides` unexported; `transactionAttempts` under 1 throws; no `transaction` on a Postgres mutation's `ctx.db` (a savepoint that rolled back still sent its events), with `check` failing on a `.transaction()` call or a database client in module code (`nested-transaction`, `db-client-in-module`). `backoff` stays: Laravel has it. After 0.5.0: whether it also takes a number or a list, as Laravel's does (it's a function today; more forms later break no one).

Agreed as after 0.5.0, not forgotten: a week in a real app (the owner's call, 2026-11-23); the CLI showing where each function is published (`toORPCProcedure`, `toAITool` and `caller.run` references outside modules); live tests on deployed Workers (with Queues) and Vercel, run by hand from Actions, as files-sdk does (needs the owner's accounts); a `close()` on the SQLite adapter, once someone needs one; actors (`key`, `cancel`, an intentional continue; `key` first, since a job waiting for its key must not spend an attempt), pruning failed rows, a second ORM adapter before 1.0, plugins, MySQL only when asked.

## Layers

What the 2026-11-26 audit against the layers (AGENTS.md, DESIGN.md) found, with the owner's verdicts. All built on 2026-11-26 except what's rejected:

- **Build:**
  - failed jobs in a store of their own, so a queue alone keeps them (Laravel's `failed` driver; was "failed jobs kept without an outbox" above);
  - pg-boss through the database adapter's `query`, not Drizzle (was above): any adapter that runs SQL;
  - `ctx.schedule` with a `scope` (crons stay as they are);
  - `inProcess()` refusing `attempts` above 1, as it refuses a delay;
  - `job` and `attempt` on `wrap`'s call (was above);
  - core messages that name the capability, never an adapter;
  - `database: { adapter, transactionAttempts }`, like `jobs: { adapter, scope }` (the owner's shape);
  - the default backoff in the core, not the SQL adapter;
  - `DatabaseAdapter.query?` folded into `SqlDatabase`.
- **Reject:**
  - examples rewritten from helpers that take `ctx` to `ctx.run` of private functions (the owner prefers the helper);
  - dropping the Drizzle subpaths' re-export of `databaseQueue` (packaging, not a dependency);
  - the Drizzle adapters off the core's internal `causes`: they ship in the same package, so the import crosses no public boundary, and exporting it would add API nobody uses;
  - `ctx.schedule` from actions, crons and listeners: outside a transaction it can be lost or doubled, and an action already runs a mutation that schedules (DESIGN.md, "`ctx.schedule`").

## Next

1. **Use it in a real app.** What feels clunky there decides what comes next. Under way since 2026-11-28 (behind-stays-desk, ~150 functions). What it changed so far: errors defined per module with a typed `caller.try` (0.7.x); `toAITool(ctx)`, `CallerLike` and single-parse transforms (0.7.8); default messages by kind, `Input`/`Output`, `AppErrorOf`/`CallerOf`/`EventOf`, typed built-in codes (0.8.0); events keep their payload schema (0.8.1); hovers print public names (0.8.2); the CLI loads `.env` and lists every error (CLI 0.6.9). Rejected on the way: a runtime parse of stored events and a name guard (DESIGN.md).
2. **Durable events, then crons.** The plan is in DESIGN.md ("Next: listeners, plugins, durable events, crons").
   - **Done: the delivery contract.** One `Delivery` per (event, listener) with a dedupe id; `registry.jobs.run(delivery, { attempt })` resolves `done`/`failed` or throws to retry; `depth` on the envelope; payload and scope checked as plain JSON at emit; `ctx.event` without the stored scope.
   - **Done: `databaseQueue()` in `logic-sdk/drizzle/pg` and `logic-sdk/postgres`** (Postgres, Drizzle 1.0): rows in the transaction, leased first try after commit, fenced completion, Graphile-style backoff, `registry.jobs.sweep()` and `registry.jobs.retry(id)` (optional `sweep` and `retry` on the transport contract), failed rows listed by `registry.jobs.failed()`. The slot is `jobs` and the lists are `registry.definitions` (DESIGN.md, "Naming the slot").
   - **Done: `jobs: { adapter, scope }`,** optional `id` on every definer, scope at rest applied by the core (`store`/`load`, a `discarded` outcome), `kind` on every job.
   - **Done: `logic-sdk/cloudflare`:** `cloudflareQueue(env.JOBS)` alone or as `outbox(queue)`, `handleQueue(registry, batch)` for the consumer. Adapters get a `Runner` (`run`, `report`).
   - **Done: `attempts` and `delay` on listeners,** enforced by the core; adapters get `check` (refuse at startup) and `fail` (keep what a consumer failed). Tests: `begin`/`rollback` hooks, `jobs: "inline" | "manual"`, `t.jobs.drain()` and `perform()`.
   - **pg-boss: built, then removed (2026-11-27)** for `work()` on the jobs table (DESIGN.md, "Workers, one path behind the outbox, no pg-boss").
   - **Done: workers on Node** (2026-11-27): `work(registry, { concurrency })` from `logic-sdk/node` replaces `startTicking`, and `databaseQueue({ runIn: "worker" })` leaves jobs to workers in other processes. Behind an outbox every job stays a row and the queue carries signals.
   - **Done (0.7.3, 2026-11-27): `work()` in the web process takes the request's jobs** (the request answers first, the loop starts them at once), **queues** (`jobs.queues`, `queue` on listeners, crons and `ctx.schedule`, `work({ queues })` in order, a Cloudflare binding per queue), and **`failed`** on listeners and crons. DESIGN.md, "A worker in the web process, queues, and `failed`".
   - **Done: `key`, `unique` and `timeout` on listeners** (2026-11-26; `unique` in place of `dedupe`, DESIGN.md "`key`, `unique`, `timeout`"). `key` behind the outbox (2026-11-27): the queue gets a signal per key (DESIGN.md, "The order lives where the jobs wait"). Drizzle 1.0 (RC) only, like the rest of the library. Inngest (one Inngest function per listener, from `registry.definitions`) is in Later: not now (the owner, 2026-11-26).
   - **Done:** the database queue's claim tested with concurrent sweepers on real Postgres (CI sets `DATABASE_URL` for every workspace).
   - **SQLite and other ORMs:** see "Before 0.5.0".
   - **Then `vercelQueue`,** like `cloudflareQueue`: alone (after commit, lossy, documented) or inside `outbox(...)`. Subpaths per provider.
   - **Listener options:** `attempts`, `delay`, `when`, `key`, `unique`, `timeout`, `queue`, `failed` (done) in code; concurrency, backoff, DLQ in infra. An option an adapter can't honour fails at startup, in its `check`.
   - **Done: crons.** `cron({ schedule, handler, scope })` exported from a module, `registry.jobs.tick(at)` from a timer or any platform trigger (`handleScheduled` on Cloudflare), once per minute across servers with `databaseQueue` or `outbox` (`logic_cron_runs`); `work()` ticks them on Node.

   Until per-listener options exist, one event per listener, and listeners with several causes recompute from current state instead of applying payloads as deltas.
   - **From 2026-11-26, open:**
     - **Several events on one listener,** as every reference stack allows (asked 2026-11-26). `key` and `unique` now exist, so it's unblocked: each takes either payload.
     - **A stored jobs adapter with nothing ticking is silent:** jobs due now run after commit, but retries, delays and crons wait until something calls `sweep()`/`tick()` (`work()`, `handleScheduled`, a Vercel cron route). Laravel's database queue is the same without `queue:work`; with `runIn: "worker"`, nothing runs at all without a worker. Decide how it's loud.
     - **Upgrades for apps without Drizzle:** `jobsSchema` is one string, so a column added later (`claimed_at` in this release) is an `ALTER` written by hand from the changeset. Oban ships versioned migrations (`Oban.Migrations.up(version: N)`), Solid Queue copies a migration per release.
     - **A Vercel host, `handleCron(registry, request, { secret })`,** like `handleScheduled`: the shop's `app/tick/route.ts` hand-writes the secret check, the scheduled-time header, `tick` and `sweep`, the easiest thing to forget on serverless (Fable's review, 2026-11-27). The secret is passed in: the library reads no env.
     - **The conformance suites for other people's adapters,** as better-auth publishes `testAdapter`: a public API (`logic-sdk/testing`), so its own decision.
3. **CLI v0.2:** `run bookings.confirm '{…}' --as agent`, rolled back by default (`--commit` to keep it); follow `run` calls inside helpers; warn on event cycles.
4. **Plugins,** no chain: plugin types declared in `Config`, values in `createRegistry({ plugins })`, typed `meta` and ctx namespaced by plugin name, runtime `{ name, wrap?, ctx?, onRegister? }` (DESIGN.md has the shape). Still to settle: composing in order, `call.parent` for nesting, what runs inside vs after the transaction, behavior in `createTestRegistry`. Then, as subpath exports, only once a real app asks for them:
   - `tracing()`: an OpenTelemetry span per function, nested like the calls
   - `audit()`: who ran which mutation, as whom, with what outcome, denied attempts included
   - `errors()`: unexpected errors to Sentry or similar, with the call chain; domain errors skipped
   - `rateLimit()`: by actor, account or function, from `meta` (IP limits stay in HTTP)
   - `usage()`: calls per account per function, for billing or plan limits
   - `idempotency()`: a replayed webhook or double click returns the first result
   - `inspect()`: dev only, a live tree of calls, opened by the CLI
5. **Ship the agent skill with the package.** Done: `skills/logic-sdk/SKILL.md` is in the tarball and the repo `AGENTS.md` is contributor-only. Next, two channels that stay in step with the installed version:
   - **TanStack Intent-compatible:** add the `tanstack-intent` keyword and `metadata.library_version` (kept current by the release), so `intent install` and `npx skills experimental_sync` find it. About 560 npm packages carry the keyword, tRPC and trigger.dev among them; Prisma ships `skills/` in its tarball the same way, without it.
   - **A managed block in the app's AGENTS.md,** written by `logic-sdk init` (or `logic-sdk agents`), Next.js style (`next dev` writes `<!-- BEGIN:nextjs-agent-rules -->`): the rules in short, plus a pointer to `node_modules/logic-sdk/skills/logic-sdk/`. Vercel's evals (Jan 2026) scored an always-on AGENTS.md index at 100% against 53 to 79% for skills alone, which were never invoked in 56% of runs, so the rules stay always-on and the skill holds the depth.
6. **CLI later:** `init` (logic.ts, registry.ts, lint config, the AGENTS.md block), `add module`.
7. **Workflows (in progress):** durable steps, sleeps and waits on Postgres and SQLite, with the run row as the scheduling authority. See [Workflows](DESIGN.md#workflows-2026-12-11).

## Later

- **Workflows, on a real need:** parallel steps, child workflows as a primitive, closure steps, continue-as-new, a remote executor (Cloudflare Workflows or Vercel), signed URLs, a partition column, wait-targeted resume, versions, `idempotency()`, an operator `list`, and a memory store.
- **Inngest** as a jobs adapter: one Inngest function per listener, from `registry.definitions`. Not now (the owner, 2026-11-26).
- **Scheduled calls: done.** `ctx.schedule(fn, input, { at } | { delay })` from mutations, through the jobs adapter, `replace: true` by function and input. No `cancel(id)`: the row is the truth (DESIGN.md, "Operators"). Later: the CLI showing who schedules whom.
- **Operators: done.** `registry.jobs.failed()`, `forget(id)` and `invoke(cron)` next to `retry(id)`.
- **Test helpers** (Laravel `Mail::fake()`, Rails `travel_to`): `expectEmitted`, `tx.advance("1h")`, `tx.drain()`.
- **Opt-in savepoint `run`** for "try, and continue on failure" (e.g. coupons). `nest` already exists in the Drizzle adapter.
- **A second database adapter** (Kysely or Prisma) before 1.0.
- **Skills** in the package via TanStack Intent.
- **A module registry,** shadcn-style: `logic-sdk add auth` copies a module (tables, functions, tests) into your app, as code you own.
- **An admin panel** as a package (`@logic-sdk/admin`): a form per function from its JSON Schema, run as a chosen scope, filtered by `meta`. Built on `registry.definitions.functions` and run options.
- **Seeds:** a docs recipe, not a feature. A seed script calls real mutations through `registry.as(scope)`.
- Turbo if build caching starts to matter, tsdown only if CJS is needed, oxfmt, deploying apps/web.

Skipped: model callbacks and observers (we chose explicit), notifications, caching, broadcasting, soft deletes, a REPL console.

## Jobs adapter contract

- `enqueue(tx, deliveries)` inside the transaction, `deliver(deliveries, run)` after commit, `registry.jobs.run(delivery, { attempt })` from any consumer: resolves `done` or `failed` (ack both), throws to retry.
- **Transactional queues** (pg-boss, Graphile Worker): enqueue in the same transaction. **External queues** (Cloudflare Queues, Vercel Queues, Inngest, SQS): after commit (lossy), or an outbox table plus a relay (durable).
- Tests use the in-memory jobs adapter, so they're the same whatever production uses.
- Every adapter (database and jobs) runs a shipped conformance suite.

## Open

- **Tenancy sugar (maybe):** a typed `owned(table)` condition in `logic-sdk/drizzle/pg`, bound to the scope, that fails to compile on tables without `accountId`. Sugar only.
- **Top-level queries** read outside a transaction, so a query with several selects can see different snapshots. `READ ONLY` alone doesn't fix it: under Postgres' default `READ COMMITTED` each statement still takes a fresh snapshot, so it needs `REPEATABLE READ READ ONLY` ([isolation](https://www.postgresql.org/docs/current/transaction-iso.html)). On SQLite, the kept reader connection is shared by concurrent queries, so a snapshot needs a connection per query, as transactions already have. **Designed, parked by the owner (2026-11-30):** an opt-in `query({ snapshot: true })` (correctness, so on the definition; adapters declare it, `createRegistry` refuses it where missing: D1 can't); nested queries join the snapshot; a snapshot query run inside a mutation reads in the mutation's transaction (documented, not thrown, unlike Rails' `isolation:`); mutations unchanged (`FOR UPDATE`, constraints). Not always-on like Convex: on SQL it takes a single-select query from 1 round trip to 3 (Drizzle awaits `begin`), +40–60 ms from a far Worker. Only Convex does it by default; Rails, Prisma and Drizzle offer it per transaction, Laravel and Ecto don't. What would change it: a driver that sends `BEGIN` with the first statement.
- **A typed proxy** (`caller.bookings.confirm(input)`) as sugar over `run`, after a type-cost prototype.

## Sources

- Agent skills: [TanStack Intent](https://tanstack.com/intent/latest/docs/overview), [vercel-labs/skills](https://github.com/vercel-labs/skills), [Next.js AI agents guide](https://nextjs.org/docs/app/guides/ai-agents), [AGENTS.md outperforms skills](https://vercel.com/blog/agents-md-outperforms-skills-in-our-agent-evals), [Agent Skills spec](https://agentskills.io/specification)
- Convex: [runtimes](https://docs.convex.dev/functions/runtimes), [OCC](https://docs.convex.dev/database/advanced/occ), [actions](https://docs.convex.dev/functions/actions), [scheduling](https://docs.convex.dev/scheduling/scheduled-functions), [application errors](https://docs.convex.dev/functions/error-handling/application-errors)
- Frameworks: [Rails transactions](https://api.rubyonrails.org/classes/ActiveRecord/Transactions/ClassMethods.html), [Rails rescue_responses](https://guides.rubyonrails.org/configuring.html), [Laravel transactions](https://laravel.com/docs/database#database-transactions), [Laravel errors](https://laravel.com/docs/errors), [Ecto.Repo](https://ecto.hexdocs.pm/Ecto.Repo.html), [Oban](https://hexdocs.pm/oban/Oban.html), [Postgres isolation](https://www.postgresql.org/docs/current/transaction-iso.html)
- RPC: [tRPC metadata](https://trpc.io/docs/server/metadata), [oRPC metadata](https://orpc.dev/docs/metadata), [oRPC errors](https://orpc.dev/docs/error-handling), [AI SDK tool()](https://ai-sdk.dev/docs/reference/ai-sdk-core/tool)
- Platforms: [Cloudflare Vitest integration](https://developers.cloudflare.com/workers/testing/vitest-integration/), [Hyperdrive with postgres.js](https://developers.cloudflare.com/hyperdrive/examples/connect-to-postgres/postgres-drivers-and-libraries/postgres-js/), [Vercel waitUntil](https://vercel.com/changelog/waituntil-is-now-available-for-vercel-functions)
- Jobs and events: see RESEARCH.md
- Comparables: [NestJS outbox](https://docs.nestjs.com/reliability/outbox), [DBOS](https://docs.dbos.dev/typescript/tutorials/transaction-tutorial), [pg-boss](https://github.com/timgit/pg-boss)
- Boundaries: [Packwerk](https://github.com/Shopify/packwerk/blob/main/USAGE.md), [Elixir boundary](https://boundary.hexdocs.pm/Boundary.html), [dependency-cruiser](https://github.com/sverweij/dependency-cruiser/blob/main/doc/rules-reference.md)
- Tooling: [TanStack Intent](https://tanstack.com/intent/latest/docs/overview), [Stately Inspector](https://stately.ai/blog/2024-01-15-introducing-stately-inspector), [files-sdk repo](https://github.com/haydenbleasel/files-sdk)
