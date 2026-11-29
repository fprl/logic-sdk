---
"logic-sdk": patch
---

Skill and docs: one system scope shape everywhere (`{ kind: "system", job, actor: null }`, plus `accountId` when it acts for one account), `accountId` for the tenant, `cron` in the `init` line, and fixes where the docs contradicted the code (an `await` missing in the fetch recipe, a Workers snippet that never ticked crons, `AIMeta`'s fields, `ctx.signal` in listeners). No code change.
