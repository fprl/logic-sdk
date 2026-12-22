# AGENTS.md

Working on logic-sdk itself. For how apps use it, read the skill we ship: [`packages/logic-sdk/skills/logic-sdk/SKILL.md`](packages/logic-sdk/skills/logic-sdk/SKILL.md). Humans: start with [CONTRIBUTING.md](CONTRIBUTING.md).

## Commands

```bash
bun install
bun run format   # oxfmt: run it before you commit
bun run test     # build, typecheck, lint, publint/attw, then core, CLI and both examples' tests
bun run --filter web dev   # docs site
```

## Layout

- `packages/logic-sdk`: the core and subpath adapters (`ai`, `orpc`, `fetch`, `drizzle`, `cloudflare`, `node`, `testing`). `src/` is by layer:
  - `src/*.ts`, `src/drizzle/*.ts`: one entry per `exports` subpath, re-exports only.
  - `src/core/`: `registry.ts` (`init`, `createRegistry`: calls, transactions, ctx), `types.ts` (the public types, plus the brand and internal symbols), `jobs.ts` (running jobs, crons, `registry.jobs`), `in-process.ts` (`inProcess()`, the default adapter), `errors.ts`, `schedule.ts` (cron matching), `testing.ts`.
  - `src/adapters/`: `stored-jobs.ts` (the jobs table, any SQL database), `postgres.ts`, `sqlite.ts`, `drizzle-pg.ts`, `drizzle-sqlite.ts`, `cloudflare-queue.ts`.
  - `src/hosts/`: `node.ts` (`work`), `cloudflare.ts` (`handleQueue`, `handleScheduled`).
  - `src/integrations/`: `ai.ts`, `orpc.ts`, `fetch.ts`.
  - `test/` mirrors it: `core/`, `testing/`, `adapters/`, `hosts/`, `integrations/`, plus `conformance/` (`*.suite.ts`: the jobs table's and every jobs adapter's guarantees, run from `adapters/`), `support/` (shared fixtures) and `types/` (`types.check.ts`, checked by `tsc`).
  - `skills/logic-sdk/SKILL.md` ships in the tarball.
- `packages/cli`: `logic-sdk list | show | graph`. Static analysis with oxc (`src/analyze.ts`), runtime facts from loading the registry (`src/project.ts`).
- `examples/shop` (one app on Node, Workers and Next.js) and `examples/bookings` (six modules) use PGlite by default. Real Postgres tests cover the bookings race and the shop's Workers host.
- `apps/web`: the docs site.
- `DESIGN.md`: decisions and why. `RESEARCH.md`: how other stacks do it. `ROADMAP.md`: what's next.

## Rules

- **Done means `bun run test` passes.** Change the skill, the docs and the examples in the same change as the API.
- **Every call shape the docs or the skill show has a test,** at least in `test/types/types.check.ts`. `toAITool(ctx, fn)` was documented and never compiled, so 0.7.7 broke it unseen.
- **Every change to a published package gets a changeset** (see CONTRIBUTING.md). No hand edits to `CHANGELOG.md` or versions.
- **Decisions go in DESIGN.md with the reason and what would change it.** Claims about other libraries cite a source; inference is labelled.
- **Reference stacks, in order:** Vercel, TanStack, Convex, then Rails, Laravel, Laravel Rust, Phoenix.
- **Before designing a mechanism, check what the stacks do.** Retries, claims, scheduling, failure handling, test helpers: read how Rails, Laravel, Laravel Rust and Phoenix (Oban) do it, and the TS stacks where they have one, from their source or docs, not memory. Then say what we take from them: all of it, some, or nothing, and why. Designing first and checking after is how fixes kept needing fixes (see DESIGN.md, "Jobs").
- **A queued job's life follows one model: a lease the runner extends** (DESIGN.md, "The jobs model", which names the source of each part: SQS's visibility timeout and receipt, Laravel Cloud's and the Vercel Queues SDK's extension, Laravel's worker for retry and fail). Claim, extend, retry, fail and order don't mix in pieces from other stacks. Those are for what surrounds it: enqueue, crons, workers, names.
- **Keep the core small:** every change names its layer and passes that layer's test (below).

## How we build a feature

One app uses logic-sdk: Behind Stays. So there's no backwards compatibility: rename, remove and migrate the app instead. We built workflows (2026-12) this way, and every step caught something.

1. **Research.** Read how the reference stacks and the closest products do it, from source or docs. They're references, not specs.
2. **Spec, then converge.** Write the spec. A second model reviews it (Astra: `codex exec -m gpt-6.3-astra`, read-only), and so does a subagent (Fable or Opus) that judges the foundation, not only bugs. Reproduce each finding, then accept it or reject it with one line of reason. Stop when they agree. Then build the full reviewed version: no size cuts.
3. **Names.** Read every public name and shape yourself against the namespaces that exist before it passes. Calls are `ctx.<verb>(definition, input, options)`. Operators sit beside their siblings (`registry.workflows` next to `registry.jobs`, not `registry.workflowRuns`).
4. **Build in phases.** Codex (`codex exec -m gpt-6.2-sol`) codes each phase from a written brief, tests first. After each phase, review the diff line by line for:
   - over-engineering and clever indirection
   - defensive code for states that can't happen
   - duplicate helpers
   - anything a type or one guarded SQL statement already proves
   Send it back until the diff is clean.
5. **Checkpoints.** After a risky phase (SQL, concurrency, delivery, hosts), Astra reviews the committed range. Write the brief in plain terms ("a sequence of calls", "when a lease changes hands"): attack wording trips the provider's filter. Fix what reproduces, then reject impossible cases with a reason.
6. **Tests: the minimum.** Test behavior through the public API, one test per rule. Keep the regressions from real bugs, the races that prove the design (on real Postgres), and permissions and isolation. Don't write matrices over private decisions, what-ifs, or a case repeated per dialect when the SQL doesn't differ. When the count grows, ask Astra for a cut list.
7. **Fix the lib as you go.** A bug found in existing code gets fixed in the same branch, with a regression test and a line in the changeset.
8. **Ship it whole.** The API, the CLI (`list`, `show`, `graph`), the concept page, the reference, the guides, `SKILL.md`, an example in `examples/`, DESIGN.md and ROADMAP go in one change. So does the front door: a home page section, the docs introduction and the README. Write the docs in ASD-STE100 (`ste-lint.py` from the asd-ste100 skill: 0 hard findings on new pages), then run `lint:prose`.
9. **Release.** Add changesets, open a PR, and wait for CI on real Postgres. An Opus code review and Astra's sign-off come before the merge. Then merge the Version Packages PR and check with `npm view logic-sdk version`.

## Layers

Something that fits no layer, or two, is a design question before it's code. Why, and the stacks behind it: DESIGN.md, "Layers".

| Layer | What's in it | Its test |
|---|---|---|
| **Userland** | the app: its rows and their status, its scope's shape, policies, events, handlers, routes, UI | it needs to know what the app's data means |
| **Extensions** | plugins, dashboards, the CLI, and the integrations `ai`, `orpc`, `fetch` (your functions as AI tools, oRPC procedures, an HTTP handler) | it uses the public API and its own `meta.<name>`, nothing else |
| **Core** | `logic-sdk`, plus `logic-sdk/testing` (the only code allowed `INTERNAL`) | it means the same on every adapter, and correctness depends on it |
| **Adapters** | `inProcess`, `drizzle/*`, `postgres`, `sqlite`, `cloudflareQueue` | one core contract on one technology: it does what the contract says, or refuses at `createRegistry` |
| **Hosts** | `work`, `handleQueue`, `handleScheduled` | it turns one platform signal into one public call |
| **Platforms** | Postgres, SQLite and D1, Workers and Queues, Vercel, Node | capacity and operations, set in their own config, which the library never reads |

- **The core never names an adapter or a provider,** in code or in messages. It names the capability ("can't hold jobs"), and the adapter names itself.
- **Capabilities are declared** (`holds`, `replaces`, `retry`…) and the core refuses what's missing: at `createRegistry` when it can, at the call otherwise. Never silently.
- **An adapter depends on another only through a core contract** (`SqlDatabase`, `JobsAdapter`). Re-exporting one, to save an import, is fine.
- **An option is correctness or capacity.** If two deployments with different values could end up with different data, it's correctness: a core option, on the definition or the registry. Otherwise it's capacity: the adapter's factory options, or `meta.<adapter>` on one definition.
- **The library defines no scope fields and holds no domain state:** the app's row is the truth.
