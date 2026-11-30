---
"logic-sdk": patch
"@logic-sdk/cli": patch
---

**Breaking: errors are definitions.** Define each refusal in its module with `error({ id?, kind?, details?, message?, meta? })` and export it from the index, like an event: its code is `"<module>.<export>"`. Raise it with `throw ctx.error(minNights, { min: 3 })`; `ctx.error.notFound()` and `ctx.error.deny()` are built in. `ctx.errors` is gone: `reject("code")` and `conflict("code")` become defined errors. `DomainError` and `isDomainError` are now `AppError` and `isAppError`.

- `details` is a schema, checked where raised; only what it keeps leaves. `message` takes details with `$name`.
- `minNights.is(e)` checks for one error and types its details.
- `caller.try(fn, input)` returns `{ ok, value }` or `{ ok: false, error }`, the error typed by code from your registry, for a `switch` at the edge. End it with `default: throw r.error`.
- `e.trail` is the call path an error was raised in.
- Built-in codes are camelCase: `<module>.notFound`, `<function>.invalidInput`.
- `retry: (error) => boolean` on listeners and crons names which app errors are worth another try; by default only a `conflict`, and anything unexpected always retries.
- CLI: `show <function>` lists what it fails with; `show <error>` and `list --kind error` list errors and what raises them.
