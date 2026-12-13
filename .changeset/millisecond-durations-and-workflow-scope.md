---
"logic-sdk": minor
---

All durations are in milliseconds. Times you pass are `Date` objects. Times the API returns are ISO strings.

Multiply existing listener delays and timeouts, scheduled call delays, workflow sleeps and wait timeouts by 1,000. Convert adapter hold limits, leases, backoff return values, worker poll intervals, and shutdown timeouts the same way. The defaults keep their durations. Applications that use `defaultBackoff` now receive milliseconds.

Pass a `Date` to the test harness for `now`, `until`, and cron times. Convert existing ISO strings with `new Date(value)`.

Use `ctx.start(workflow, input, { runId, scope })` to start a run with the whole scope you provide. Existing runs keep their original scope across duplicate starts, resumes, and retries.
