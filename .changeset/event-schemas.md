---
"logic-sdk": patch
---

An event keeps its payload schema's type as written (`event.payload`), like a function's `input`, so a stored row can be checked with it: `z.object({ name: z.literal("tasks.escalated"), data: tasks.escalated.payload })`.
