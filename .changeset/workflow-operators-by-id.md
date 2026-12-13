---
"logic-sdk": patch
---

`registry.workflows.get` and `cancel` take a workflow's ID as well as its definition, so you can cancel the runs of a workflow you deleted. `prune` works after the last workflow is gone.
