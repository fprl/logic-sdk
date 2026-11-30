---
"logic-sdk": patch
---

A foundation pass:

- `toAITool(ctx, fn)` compiles again inside an action, listener or cron. Integrations take a `CallerLike<Scope>` (what runs any function): a `Caller`, or such a ctx. Type helpers that build tools from either with `CallerLike<Scope>`.
- `toAITool` parses the model's input once, with the function's schema: a `.transform()` works, and bad input reaches the model as `invalidInput` with its issues, from a caller or a ctx.
- `JobsAdapter.runsNow` replaces the `RUNS_NOW` symbol and the `InProcess` type. A jobs adapter without `runsNow` needs `jobs.scope.load`, checked at `createRegistry` (no longer in the types).
- An error can't be named `notFound`, `forbidden` or `invalidInput`: `createRegistry` refuses it, since the library raises those codes.
- `meta` is one plain shape on functions, listeners and crons: `ForFunctions` and `ForListeners` are gone. `type AIMeta = { ai?: { description?: string } }`.
- The top-level `createRegistry` export is gone: use the one `init()` returns.
