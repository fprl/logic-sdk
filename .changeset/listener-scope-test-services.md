---
"logic-sdk": patch
---

Listeners can say who their jobs run as: `scope: (p) => ({ kind: "system", job: "agents.wake", organization: p.organization })`, the whole scope, from the payload, at commit, like `key`. It's saved through `jobs.scope.store` and rebuilt by `load` like every stored scope, so the job still runs after the member who emitted leaves, and `registry.jobs.failed({ scope })` matches who it ran as. The event's other listeners keep the emitter's scope. `t.jobs.perform(listener, payload)` takes no `{ scope }` for such a listener.

**Breaking, tests:** `createTestRegistry` never uses the registry's services. `services` is typed as the registry's, by name (a typo is a compile error), and a service a test didn't pass throws when touched, naming it, instead of being `undefined` (when some were passed) or the registry's real client (when none were). Pass the ones each test uses: `createTestRegistry(registry, { services: { ...testServices, llm: () => model } })`.

Docs: who a job runs as, with a diagram and a table of cases; `authorize` and `scope` (who may call, and who it is); test services.
