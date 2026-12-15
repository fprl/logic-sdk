---
"logic-sdk": patch
---

Workflow action steps now receive `ctx.signal`. It aborts when the run is cancelled or its worker loses it, so pass it to `fetch`. A workflow turn starts no new step after 10 minutes: the run continues in a new turn with a fresh lease, instead of failing with `unknownOutcome` when another worker takes it over.

Fix: after 15 minutes, a workflow turn stopped checking whether it still held its run, so a cancel or a takeover went unseen until the step returned. It now keeps checking.
