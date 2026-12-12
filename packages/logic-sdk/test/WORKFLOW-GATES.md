# Workflow test gates

Run from the worktree root. Phase 3c includes the ordinary package suite and both earlier workflow gates. The committed Postgres cases are registered when `DATABASE_URL` is set.

The existing jobs table cases also run with an idle workflow registered on PGlite, SQLite, and real Postgres. The fixture adds one definition and the workflow tables. The case bodies and assertions are shared with the ordinary job-only runs.

| Gate | Command |
| --- | --- |
| 2 | `bun run --filter logic-sdk test:workflows:2` |
| 3a | `bun run --filter logic-sdk test:workflows:3a` |
| 3b | `bun run --filter logic-sdk test:workflows:3b` |
| 3c | `DATABASE_URL=postgres://postgres:postgres@localhost:55433/postgres bun run --filter logic-sdk test:workflows:3c` |

## P0 mapping

Numbers identify lines in the supplied `wftests/test-list.md`. Suite names are relative to `test/conformance/`. Tests in the store, callers, interpreter and delivery suites register on PGlite and SQLite. The races suite registers on separate real Postgres and file-backed SQLite connections.

| P0 | Gate and test |
| --- | --- |
| 17 · Start with input and read its result | 3b interpreter · starts with raw input, runs inline using parsed input and exposes parsed output |
| 18 · Repeat a start with changed input | 3a callers · start exposes the raw run and dedupes equivalent raw objects, and a conflicting start refuses the caller and leaves the original run unchanged. Changed input is rejected as specified. |
| 20 · Workflow name and run ID isolation | 3b interpreter · a resume addresses exactly one workflow and run ID |
| 21 · Concurrent starts | 3c races · competing committed connections create one run and only the winning input reaches execution |
| 26 · Atomic start and app write | 3a callers · a nested start and app write commit or roll back together |
| 27 · Resume rollback | 3b interpreter · only committed early resumes can become workflow input |
| 28 · Cancellation rollback | 3b interpreter · rolling back cancellation preserves the open wait and a kept value. The committed side is covered by cancellation clears sleeping runs and open waits without admitting later work. |
| 34 · Replay uses the recorded branch | 3b interpreter · replays the cached branch and keeps the original relative sleep deadline |
| 35 · Replay after reopening storage | 3c races · reopening the database preserves a committed result and an open wait. Interrupted attempt persistence is exercised by the action crash test. |
| 36 · Repeated names | 3b interpreter · counts repeated names independently across intervening names and replay |
| 46 · Uncommitted mutation checkpoint | 3c races · an interrupted mutation loses its uncommitted effect and takeover commits once |
| 47 · Committed mutation checkpoint | 3c races · reopening the database preserves a committed result and an open wait. The separate lost acknowledgement boundary is covered in 3b by a wrapper failure after commit cannot override the recorded result or repeat the effect. |
| 48 · Repeated external action after interrupted recording | 3c races · crashes on either side of provider dispatch spend tries and preserve the provider key |
| 53 · Backoff and earlier success | 3b interpreter · step retries respect backoff and exhaustion and replay earlier success |
| 54 · Exhaustion and stable error | Same 3b interpreter test as P0 53, including a drain after the final failure. |
| 67 · Relative sleep at its original deadline | Same 3b interpreter test as P0 34, including just before and exactly at the deadline. |
| 68 · Absolute sleep | 3b interpreter · an absolute sleep advances on its requested instant in the frozen clock. 3c delivery · Workers scheduled dispatch leaves a future absolute sleep parked and handles due work. |
| 78 · Early resume, including while asleep | 3b interpreter · takes FIFO values sent while sleeping, once per untimed occurrence including identical values |
| 79 · FIFO and distinct identical values | Same 3b interpreter test as P0 78, including timeout of the empty fourth occurrence. |
| 82 · Unknown and terminal run | 3a callers · resume distinguishes missing, kept and finished while cancel transitions once. 3b interpreter checks completion refusal and retry reopens the uncaught step and consumes values kept during failure. The spec accepts resumes to failed runs. |
| 83 · Resume validation | 3b interpreter · rejects undeclared wait names and invalid values before changing an open wait |
| 91 · Timeout and replayed null | Same 3b interpreter test as P0 78, plus 3a store · claim commits the expired wait's JSON null with the new receipt. |
| 92 · Resume before deadline, worker advances late | 3b interpreter · committed early resumes survive late delivery and equal or late resumes feed the next occurrence |
| 93 · Preserve a settled timeout | Same 3b interpreter test as P0 92, using the already settled run. |
| 94 · Expired unswept wait | Same 3b interpreter test as P0 92, using the equal and late runs before either is swept. |
| 95 · Concurrent deadline and resume | 3c races · a committed deadline and resume race settle the timeout once and retain the value for the next wait. Exact equality is also frozen in 3a and 3b. |
| 100 · Cancel a sleeping run | 3b interpreter · cancellation clears sleeping runs and open waits without admitting later work. Cancellation reasons are excluded by the spec. |
| 101 · Cancel an open wait | Same 3b interpreter test as P0 100. It verifies the public run and matching resume result. |
| 102 · Cancel an in-flight action | 3b interpreter · cancelling an action turn fences both successful and failing late outcomes |
| 111 · Single owner, unrelated ID advances | 3c races · an active claim excludes duplicate wakes and sweepers while another ID can advance |
| 112 · Takeover and stale fences | 3c races · takeover after an expired claim fences the old query result. 3a store independently checks each stale worker transition. |
| 114 · Recover before a wake is delivered | 3c delivery · sweep recovers dropped starts and resumes and ignores quiet waits. Future timers are covered by the Workers scheduled test. |
| 115 · Resume races a park | 3c races · a committed resume racing a park reaches exactly one occurrence without a wake |
| 117 · Node polling and Workers scheduled dispatch | 3c delivery · Node drains a workflow backlog continuously using the existing worker, and Workers scheduled dispatch leaves a future absolute sleep parked and handles due work |
| 123 · Inspect an open wait | 3b interpreter · custom step IDs settle the correct named wait and parse a resumed value once. It checks the documented SQL open-wait predicate. The operator list is excluded by the spec. |
| 126 · Restore the starter's scope | 3b interpreter · resumer scope cannot replace the starter's scope, rebuilt from current data once per turn |
| 143 · Ordered frozen-clock drain | 3b interpreter · drain reselects newly due workflow work before a later scheduled cancellation. Absolute and relative timing tests exercise exact boundaries. |

## Spec resolutions

- `registry.workflows.get`, `retry`, and `cancel` address a run with `(workflow, { runId })`. `prune` takes `{ before }`. The run view exposes output only on done runs, errors only on failed runs, and wait fields only on waiting runs. SQL NULL represents absence or a void result. Stored JSON null represents the value null.
- The schema uses composite keys and the due index. The contract leaves foreign keys and defaults open, so the schemas omit them and the prune transition owns dependent deletion.
- The names and signatures of the store seams are internal. The self-cancellation record seam is usable only after the same transaction passes the cancellation fence.
- Queue priority applies before age across both sources. The sweep fixtures set exact eligibility times in the database, including Postgres candidates within one millisecond, and verify that a losing job still runs on its first attempt.
- The transaction admission test holds an admitted write in its async validator and attempts a second write once the mutation has returned. The first can finish after the second is refused. The event-loop barrier lets the commit continuation reach its pending-work wait without sleeping.
- The start-and-prune race pauses Postgres at the failed insert before the locked read. SQLite's writer lock serializes that interval, so the SQLite case starts while the other connection's prune is still uncommitted.
- Drain orders eligible items by time throughout. The generation guard allows all 101 independent siblings and refuses to dispatch the 101st turn of a single workflow.
- An intentionally cancelled run counts as finished in the amended Postgres gate. The test cancels after the first mutation settles, so the exactly-once assertion applies to every run.
- The expiry fixtures use a long lease so a stalled worker cannot renew while a test forcibly expires it. The Postgres crash probe throws after a confirmed commit. The SQLite mutation interruption rolls back before a second writer takes over.
- Phase 2 includes the §6.7 compile fixtures. The documentation, shipped skill, bookings example and CLI listing in §6.7 are completion work.
