---
"logic-sdk": patch
"@logic-sdk/cli": patch
---

**Breaking: errors are definitions.** Define each refusal in its module with `error({ kind?, details?, message? })` (export it from the index, like an event; its code is `"<module>.<export>"`) and raise it with `throw ctx.error(minNights, { min: 3 })`. `ctx.errors` is gone: `ctx.errors.reject("code")` and `conflict("code")` become defined errors, `ctx.errors.notFound()` and `deny()` become `ctx.error.notFound()` and `ctx.error.deny()`. A module raises only its own errors. `details` is a schema, checked where raised; only what it keeps leaves. `message` is a default for logs and AI models.

- `Messages<typeof registry>`: one message per error, checked complete, so a new error without one is a type error.
- `isDomainError(e, error)`, `isDomainError(e, "bookings.minNights")` and `isDomainError(e, "bookings.*")` narrow `details`; string codes are typed after `declare module "logic-sdk" { interface Register { registry: typeof registry } }`.
- `retry: (error) => boolean` on listeners and crons decides which failures are tried again, over `defaultRetry` (anything unexpected, and a `conflict`).
- CLI: `show <function>` lists what it fails with; `show <error>` and `list --kind error` list errors and what raises them.
