---
"logic-sdk": minor
---

Use workflows for work that must continue after a pause or restart. Workflows store their progress in Postgres or SQLite. Start, resume, or cancel a run from a mutation. Use query, mutation, and action steps, plus sleeps and named waits.

Mutation writes commit with the step's recorded result. An action's stable step ID can serve as its provider idempotency key. Use `registry.workflows` to inspect, retry, cancel, or prune runs. To address an existing run, pass its ID after the workflow definition. Each resume message names the wait and supplies its value. Use the Node or Cloudflare hosts to run due work. Test workflows with simulated time and the jobs harness.

The exported `jobsSchema` and `workflowsSchema` SQL can run again when their tables and indexes already exist.

Workflow error reports include the workflow name and run ID. During a rolling deploy, a registry that lacks the workflow reports a retry. It makes the run available again after a delay.

This release also fixes these issues:

- Validation issues with no path keep their app error when the workflow records it.
- Node workers keep wakes that arrive during a sweep. They stop without an extra poll delay when a sweep ends during shutdown.
- The test harness preserves earlier inline failures and runs newly due work at its simulated time. A failed drain keeps work it has yet to dispatch.
