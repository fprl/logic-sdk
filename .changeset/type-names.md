---
"logic-sdk": minor
---

Type names for userland: `Input<typeof x>` / `Output<typeof x>` (a function or a schema) replace `In`, `Out`, `FnIn` and `FnOut`; `AppErrorOf<typeof registry>` (it took the modules map), `CallerOf<typeof registry>` and `EventOf<typeof registry>` are new. Built-in error codes are typed from your functions' and modules' names, so `case "agents.updte.forbidden"` no longer compiles. Docs: reusing a function's schema at the edge, and third-party callbacks with nobody signed in.
