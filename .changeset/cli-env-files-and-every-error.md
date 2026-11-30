---
"@logic-sdk/cli": patch
---

The CLI loads your app's `.env` and `.env.local` before importing it, as Vite does: `.env.local` wins, and a variable already set wins over both. `--env-file <path>` (repeatable, on every command) loads another file after them. When loading still fails, `app-load-failed` says which env files it read.

`show <function>` lists every error a call can fail with: its own, then what the functions it runs raise, transitively (`availability.datesUnavailable  via availability.hold`), then the built-ins (`<id>.forbidden` with `authorize` or `deny()`, `<id>.invalidInput` with `input`, `<module>.notFound` from `ctx.error.notFound()`). `--json` has them as `failsWith: [{ code, via, builtIn }]`; `fails` is unchanged.
