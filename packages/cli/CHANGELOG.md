# @logic-sdk/cli

## 0.8.0

### Minor Changes

- 12885e4: **Breaking:** functions have one kind, `fn`, as in `logic-sdk`. `list --kind fn` replaces `--kind query`, `mutation` and `action`, and `kind` is `"fn"` in the JSON of `list`, `show` and `graph`.
  
  The CLI now looks for `src/logic/registry.ts` by default. To keep `src/registry.ts`, add `"logic-sdk": { "registry": "src/registry.ts" }` to your `package.json`.
  
  Listeners and crons show what they emit, schedule and start themselves, in `show`, `graph` and an event's `emittedBy`.

### Patch Changes

- Updated dependencies [12885e4]
  - logic-sdk@0.11.0

## 0.7.2

### Patch Changes

- 593bc0f: The CLI reads a shared modules object from the file that exports it.
- Updated dependencies [593bc0f]
  - logic-sdk@0.10.2

## 0.7.1

### Patch Changes

- Updated dependencies [0033dc8]
  - logic-sdk@0.10.0

## 0.7.0

### Minor Changes

- 4feaf97: List workflows with `logic-sdk list --kind workflow`. Use `logic-sdk show` to inspect a workflow's input, waits, and step functions. The graph commands show steps and the mutations that start, resume, or cancel runs.

  `logic-sdk show` also lists the workflows that raise an application error, including errors with explicit IDs.

### Patch Changes

- Updated dependencies [4feaf97]
  - logic-sdk@0.9.0

## 0.6.9

### Patch Changes

- 0dca534: The CLI loads your app's `.env` and `.env.local` before importing it, as Vite does: `.env.local` wins, and a variable already set wins over both. `--env-file <path>` (repeatable, on every command) loads another file after them. When loading still fails, `app-load-failed` says which env files it read.

  `show <function>` lists every error a call can fail with: its own, then what the functions it runs raise, transitively (`availability.datesUnavailable  via availability.hold`), then the built-ins (`<id>.forbidden` with `authorize` or `deny()`, `<id>.invalidInput` with `input`, `<module>.notFound` from `ctx.error.notFound()`). `--json` has them as `failsWith: [{ code, via, builtIn }]`; `fails` is unchanged.

## 0.6.8

### Patch Changes

- Updated dependencies [70f709b]
- Updated dependencies [70f709b]
  - logic-sdk@0.8.0

## 0.6.7

### Patch Changes

- 4dddbaa: **Breaking: errors are definitions.** Define each refusal in its module with `error({ id?, kind?, details?, message?, meta? })` and export it from the index, like an event: its code is `"<module>.<export>"`. Raise it with `throw ctx.error(minNights, { min: 3 })`; `ctx.error.notFound()` and `ctx.error.deny()` are built in. `ctx.errors` is gone: `reject("code")` and `conflict("code")` become defined errors. `DomainError` and `isDomainError` are now `AppError` and `isAppError`.

  - `details` is a schema, checked where raised; only what it keeps leaves. `message` takes details with `$name`.
  - `minNights.is(e)` checks for one error and types its details.
  - `caller.try(fn, input)` returns `{ ok, value }` or `{ ok: false, error }`, the error typed by code from your registry, for a `switch` at the edge. End it with `default: throw r.error`.
  - `e.trail` is the call path an error was raised in.
  - Built-in codes are camelCase: `<module>.notFound`, `<function>.invalidInput`.
  - `retry: (error) => boolean` on listeners and crons names which app errors are worth another try; by default only a `conflict`, and anything unexpected always retries.
  - CLI: `show <function>` lists what it fails with; `show <error>` and `list --kind error` list errors and what raises them.

- Updated dependencies [4dddbaa]
  - logic-sdk@0.7.7

## 0.6.6

### Patch Changes

- a726b80: `show --json` gives listeners and crons a `kind` (`"listener"`, `"cron"`), like functions.
- Updated dependencies [a726b80]
- Updated dependencies [a726b80]
- Updated dependencies [a726b80]
  - logic-sdk@0.7.2

## 0.6.5

### Patch Changes

- d3a6c84: A cron has a handler, like a listener: `cron({ schedule, scope, async handler(ctx) { await ctx.run(fn) } })`, replacing `run: () => fn` and `input`. Name it after its work. Every `ctx.run` in it checks that function's policy against the cron's scope, and it can run its module's private functions.
  - The handler gets `ctx.cron` (`id`, `scheduledAt`, `attempt`), and `ctx.scope` is typed as the scope it declares.
  - `wrap` and plugins see each run as `kind: "cron"` with its `meta`.
  - `t.jobs.perform(cron, { at? })` runs one cron in a test.
  - pg-boss tunes a cron's queue from its `meta.pgBoss`; `work(..., { crons })` is gone.
  - The CLI shows what a cron's handler runs.
- Updated dependencies [d3a6c84]
  - logic-sdk@0.7.1

## 0.6.4

### Patch Changes

- f417377: `ctx.run(fn, input, { scope })` takes the whole scope and no longer merges it over the caller's: write `{ scope: { ...ctx.scope, locale: "es" } }`. A partial scope could type-check and still build one that's none of your variants, passing a policy without the fields it promises. The CLI skips a spread of the caller's own scope, so `(scope: locale)` still names what changed.
- Updated dependencies [f417377]
- Updated dependencies [f417377]
  - logic-sdk@0.7.0

## 0.6.3

### Patch Changes

- 9cb2bff: `show` says when a function declares an `input` or `output` that JSON Schema can't express (a `Date`, a transform), instead of "not declared" or "unknown". `--json` adds `declaresOutput`.
- Updated dependencies [9cb2bff]
  - logic-sdk@0.6.3

## 0.6.2

### Patch Changes

- 5a12738: `list`, `show` and `graph` show private functions (ones their module's index doesn't export) as the runtime names them, `files.(private) record` or `files.<id>`, with their own edges. `list` also shows listeners, crons and events no index exports, which never run. What no index reaches is found by its definer from `init()`, aliases included, and a run the CLI can't resolve shows as `(dynamic)` instead of a guessed name.
- a38d9fc: The CLI reads modules in workspace packages: paths are real paths, as Node and TypeScript resolve them, so a module linked into `node_modules` is no longer skipped as a dependency. `list` also reports what's defined in files no module imports (a forgotten `export * from "./listeners"`), from every file in the registry's folder and each module's, tests aside.
- Updated dependencies [5a12738]
  - logic-sdk@0.6.2

## 0.6.1

### Patch Changes

- 2de697d: `show` and `graph` find a module's code the way your app does: from the file the registry imports, through `export *`, `export { a as b }` and imports. Any layout works, `orders.ts` beside an `orders/` folder included, and a renamed export shows under its exported name. They also show `ctx.schedule(...)`: `schedules files.purge` on the mutation, and the mutation under the scheduled function's `called by`.

## 0.6.0

### Minor Changes

- e7964b8: Reads a cron's function from the registry the new way (`cron({ run: () => fn })`), so it needs logic-sdk 0.6.
- e453d76: `logic-sdk check` is removed, with its rules. What the library promises holds through its types and runtime: a query can't write, a mutation has no services, an action has no transaction, and `ctx.run` stops at 64 nested calls. Import boundaries, cycles, env and clock reads are your linter's call. `list`, `show` and `graph` are unchanged.

### Patch Changes

- Updated dependencies [e7964b8]
- Updated dependencies [9946bd4]
- Updated dependencies [e453d76]
  - logic-sdk@0.6.0

## 0.5.0

### Minor Changes

- fa397fa: The CLI knows jobs, and `check` guards the transaction.

  - **Crons and listeners:** `list --kind cron` shows each schedule, its time zone and the function it runs, and that function lists the cron as its caller; `graph` draws them in text, Mermaid and JSON; `show` prints a listener's `when`.
  - **Ids:** every command shows and links definitions by their `id`, so a renamed export keeps its name.
  - **Descriptions** come from the JSDoc above each export: `list` and `show` print its first paragraph.
  - **`check` fails on `.transaction()` in module code** (`nested-transaction`: a savepoint whose events would escape a rollback) and **on a database client created there** (`db-client-in-module`: writes outside the mutation's transaction), directly or through an app file it imports. It names functions by id when they read the clock or call `fetch` in a transaction.
  - **Policies, not exposure:** `list` shows each function's policy; `--exposed` is gone with `expose`.
  - An app whose top-level code throws something that isn't an `Error` gets the `app-load-failed` diagnostic, not a raw `TypeError`.

### Patch Changes

- Updated dependencies [fa397fa]
  - logic-sdk@0.5.0

## 0.4.0

### Minor Changes

- 61ee14d: Functions are declared with `input`, `output` and `handler(ctx, input)`, the names app-logic libraries use (Convex, oRPC, TanStack Start), instead of the AI SDK's `inputSchema`, `outputSchema` and `execute(input, ctx)`. `ctx` comes first everywhere: handlers, listeners (`on(() => event, async (ctx, payload) => …)`) and `tx.stub(fn, async (ctx, input) => …)`. Events declare `payload` instead of `schema`.

  Ctx types come straight from your config: `type QueryCtx = QueryCtx<Config>`, with the scope taken from `Config`.

  A function that takes nothing leaves out `input`: its handler is `handler(ctx)` and callers write `run(fn)` instead of `run(fn, undefined)`. `toAITool` publishes such a function as a tool with an empty object schema.

  The CLI reads `handler`, finds `ctx` as its first parameter, and `show` prints `input none` for functions without input.

  Migrating: rename `inputSchema` to `input`, `outputSchema` to `output`, `execute` to `handler` and swap its two parameters; swap the parameters of listeners and stubs; rename `schema` to `payload` in `event({...})`; drop `inputSchema: z.undefined()` and the `undefined` in `run(fn, undefined)`.

### Patch Changes

- Updated dependencies [61ee14d]
  - logic-sdk@0.4.0

## 0.3.0

### Minor Changes

- fcaaf47: Config, and per-call options on `run`. Breaking:

  - New `ctx.config`: declare its shape in `init<Config>()` (`config: { orders: { maxItems: number } }`), fill it at the entry with `createRegistry({ config })`, and read it in queries, mutations, actions and listeners. Plain data only, copied and frozen. Tests override any part of it: `createTestRegistry(registry, { config: { orders: { maxItems: 1 } } })`.
  - `run(fn, input, { scope, signal })` holds what's specific to one call. To act as someone else: `ctx.run(fn, input, { scope: { actor: system } })`.
  - Removed: `ctx.with(...)` and `caller.with(...)` (use `run`'s third argument), and the second argument of `registry.as(scope, options)`: it takes only the scope.
  - `ctx.signal` exists only on actions. A signal is checked before the call you pass it to, never between steps.
  - Adapters pass their signal on: the fetch handler uses `request.signal`, oRPC its `signal`, AI tools their `abortSignal`. `callerOptions` in `toFetchHandler` is gone.
  - CLI: new `env-in-module` rule (module code reading `process.env`, `import.meta.env`, `Bun.env` or Cloudflare's `env`, directly or through app files it imports). `show` lists the config keys a function reads and which scope keys a run changes (`config` and `scopeChanges` in `--json`).
  - Repository moved to github.com/fprl/logic-sdk.

### Patch Changes

- Updated dependencies [fcaaf47]
  - logic-sdk@0.3.0

## 0.2.0

### Minor Changes

- 713918a: Authorization, errors and agent tools, reworked. Breaking:

  - `init<Config>()` is a single call. Policies are plain sync functions you import: `authorize: member`.
  - `expose: "staff"` becomes `authorize: staff` plus `expose: true`. `expose: true` requires `authorize` and `outputSchema`. Internal functions may have `authorize` too, and it runs even when your own code calls them.
  - Policies run before input validation and must return exactly `true`. A policy that returns a Promise is an error.
  - Record rules go in `execute`: load through a scoped helper, then `if (!canCancel(actor, order)) throw ctx.errors.deny()`.
  - Errors moved to `ctx.errors`: `throw ctx.errors.reject("not_pending")`.
  - `unauthenticated()` moved to `logic-sdk/fetch`.
  - Bad input on a nested `run` is a plain Error (a bug, 500), no longer a client 400.
  - `toAITools` requires a `filter` (the agent door is opt-in). New `toAITool(caller, fn)` for one function.
  - The fetch handler no longer lists functions on `GET {base}`.
  - Node 24 is supported (`engines` is now `>=24`).
  - CLI: shows `authorize` and `exposed`, lists `can*` checks, adds the `async-can` and `unused-can` rules, and closes boundary holes (path aliases, `#` imports, files outside modules, re-exports, dynamic imports).

### Patch Changes

- Updated dependencies [713918a]
  - logic-sdk@0.2.0
