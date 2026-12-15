---
"logic-sdk": patch
---

Workflow action steps now receive `ctx.signal`. It aborts when the run is cancelled or its worker loses it, so pass it to `fetch`. A workflow turn starts no new `ctx.run` step after 10 minutes: the run continues in a new turn with a fresh lease, so on a long-lived worker a run of many steps no longer loses its lease at the 15-minute cap and fails with `unknownOutcome`. One step still has to finish within 15 minutes of its turn's start. On Workers, one invocation still ends at the platform limit.

Fix: after 15 minutes, a workflow turn stopped checking whether it still held its run, so a cancel or a takeover went unseen until the step returned. It now keeps checking.
