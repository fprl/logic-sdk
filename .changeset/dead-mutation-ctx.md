---
"logic-sdk": patch
---

A mutation's `ctx` refuses use once its transaction ended: `ctx.db`, `ctx.emit`, `ctx.schedule` and `ctx.run` throw, naming the mutation. Before, something the handler didn't await could use it after commit, and on node-postgres the statement ran on the pooled connection: on its own, or inside the next request's transaction.
