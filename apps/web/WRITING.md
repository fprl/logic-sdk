# Writing the logic-sdk docs

How every page in `apps/web/docs` is written. Read it before you change a page. It exists so the docs stay short, consistent and true.

**The docs say what the library does. How to organize an app is advice, and it lives in the skill** (`packages/logic-sdk/skills/logic-sdk/SKILL.md`).

## 1. Language: ASD-STE100, adapted

We write in Simplified Technical English (ASD-STE100), adapted for software docs. The aim: one meaning per word, short sentences, no guessing.

- **Sentences:** 20 words at most in instructions, 25 in descriptions. One instruction per sentence.
- **Paragraphs:** one topic, 4 sentences at most. Prefer a list.
- **Active voice.** "The runner tries the job again", not "the job is retried". Use passive only when nobody does the action.
- **Simple tenses:** present for facts, imperative for steps. No "will", no present perfect ("has failed" → "failed").
- **No filler:** no "simply", "just", "easily", "note that", "it's worth", "you'll want to", "in order to".
- **Plain verbs:** "make sure", not "ensure/verify"; "use", not "utilize/leverage"; "start", not "initiate"; "help", not "facilitate".
- **Noun clusters:** three words at most. "the jobs table's schema", not "the jobs table schema migration helper".
- **Do not omit words.** Keep articles and subjects ("Run the migration", not "Run migration").
- **Technical words are allowed** when they are API names or glossary terms. Put API names in code font: `ctx.run`, `authorize`.
- **Warnings:** start with the condition or the command. "If a listener is not idempotent, a retry sends the email twice."
- **No em dashes.** Use a colon, a comma or two sentences.

## 2. One word, one meaning (the glossary is the source)

Use these words with this meaning only. Every term is defined in `docs/reference/glossary.mdx`.

| Word | Means | Do not use for it |
|---|---|---|
| function | a definition made with `fn` | handler, endpoint, procedure (except oRPC's own word) |
| run (verb) | make a function execute: `caller.run`, `ctx.run` | call, invoke, execute, trigger |
| call (noun) | one run of a function, with its input | request (unless HTTP) |
| caller | what runs functions as a scope: `registry.as(scope)` or a ctx | client, user |
| scope | who runs and where (actor, account, locale) | context, session, user |
| policy | a sync function of the scope that says yes or no | guard, permission, rule |
| emit | queue an event for delivery | send, publish, fire, dispatch |
| listener | a definition that reacts to an event | handler, subscriber, consumer |
| job | one unit of work: a listener delivery, a scheduled call, a cron run or a workflow wake | task, message |
| adapter | code that connects the core to one technology (database, queue) | driver, provider, plugin |
| host | code that turns a platform signal into one call (`work`, `handleQueue`) | runtime, server |
| integration | `logic-sdk/ai`, `/orpc`, `/fetch` | adapter, plugin |
| error | an expected failure: an `AppError` with a kind and a code | exception (except for unexpected ones) |
| commit / roll back | the transaction ends and is saved / is not saved | persist, revert |

If you need a new term, add it to the glossary first.

## 3. Page skeleton

1. Frontmatter: `title` (a noun phrase), `description` (one sentence, under 20 words).
2. First sentence: what it is, in plain words.
3. A diagram, when the page explains a flow, a structure or a choice. Concept pages normally have one. Do not add a diagram that only repeats a list.
4. The smallest complete code example.
5. Rules: a bulleted list. **Bold lead words**, then one fact.
6. Sections only for what needs space. Edge cases go last, or in `<Expandable>`.
7. "See also": 2 to 4 links, only when useful.

Pages by part (Diátaxis):
- **Start:** a tutorial. Numbered steps. Each step: do this, then you see that.
- **Concepts:** explanation. What it is, how it behaves, the rules. Link to Reference for full option lists.
- **Guides:** how-to. One task per page. Numbered steps, a working result at the end.
- **Reference:** facts only. Tables and signatures. Generated from the source where possible. No stories.

Justifications and comparisons with other libraries live in `DESIGN.md`, not in the docs. One line of "why" is enough when it changes what the reader does.

## 4. Diagrams

Diagrams are code (see `docs/reference/diagrams.mdx`). Rules:
- One idea per diagram. At most 6 nodes.
- Node titles are glossary words or API names. Subtitles are 3 to 6 words.
- Number the arrows when order matters, and use the same numbers in the text below.
- Every diagram has a `caption` that states the rule it shows, in one sentence.
- Change the diagram in the same commit as the behaviour it shows.

## 5. Code that stays true

- Use `async handler(ctx, input) { ... }` and method bodies for `failed`. Leave a blank line between steps, after multi-line statements and blocks, before a final return that follows other statements, and between top-level definitions.
- Use `ts twoslash` for an example that compiles on its own. A type error fails the build. Hide the setup with `// ---cut---`. Readers hover names to see types; do not pin types with `^?` (the popup covers the text below it).
- A fragment that cannot compile alone uses plain `ts`, and stays short.
- Show real names from `examples/bookings` where possible (bookings, availability, properties).
- Every call shape a page shows has a test in `packages/logic-sdk/test` (at least in `test/types/types.check.ts`). If you add a new shape, add the test.
- Option tables come from the source (Blume's auto type table) where it works. A hand-written table names the source file it mirrors.
- CLI output shown in docs is real output from `examples/bookings`. Copy it from a run, do not type it.

## Checks

`bun run test` builds the docs with Twoslash type checks, runs `blume validate --strict`, lints prose, and checks CLI output.
Fix the reported snippet types, links or metadata, and prose at their source. Refresh CLI output with `bun apps/web/scripts/check-cli-output.ts --write`.
