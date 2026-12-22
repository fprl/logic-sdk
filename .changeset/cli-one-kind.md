---
"@logic-sdk/cli": minor
---

**Breaking:** functions have one kind, `fn`, as in `logic-sdk`. `list --kind fn` replaces `--kind query`, `mutation` and `action`, and `kind` is `"fn"` in the JSON of `list`, `show` and `graph`.

The CLI now looks for `src/logic/registry.ts` by default. To keep `src/registry.ts`, add `"logic-sdk": { "registry": "src/registry.ts" }` to your `package.json`.

Listeners and crons show what they emit, schedule and start themselves, in `show`, `graph` and an event's `emittedBy`.
