# Logic SDK

Write your logic once. Run it anywhere. One function for your API, your AI agent and your jobs, on Node, Cloudflare Workers or Vercel. Transactions, events after commit, retries and policies are built in. Your database stays yours.

[![npm](https://img.shields.io/npm/v/logic-sdk.svg)](https://www.npmjs.com/package/logic-sdk) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/fprl/logic-sdk/blob/main/LICENSE)

## Install

```sh
npm install logic-sdk zod
```

Requires Node.js 24+ (also runs on Bun and Cloudflare Workers). Mutations need Postgres or SQLite, through Drizzle or any ORM that runs SQL in a transaction. Zod is optional: any [Standard Schema](https://standardschema.dev) library works, such as Valibot or ArkType.

## Quick start

A mutation that emits an event, and a listener that reacts to it:

```ts
import { init } from "logic-sdk";
import { z } from "zod";

type Scope = { user: { id: string } | null };
export const { mutation, event, listener, createRegistry } = init<{ scope: Scope }>();

export const orderPlaced = event({ payload: z.object({ orderId: z.string() }) });

export const placeOrder = mutation({
  input: z.object({ items: z.array(Item).min(1) }),
  authorize: (scope) => scope.user !== null,

  async handler(ctx, { items }) {
    const [order] = await ctx.db.insert(orders).values({ items }).returning();
    ctx.emit(orderPlaced, { orderId: order.id }); // delivered after the commit
    return order;
  },
});

export const sendReceipt = listener({
  event: () => orderPlaced,
  attempts: 3, // tried again if the mailer fails
  async handler(ctx, { orderId }) {
    await ctx.services.mailer.send({ orderId });
  },
});
```

Register the module, then run the function from a route, an AI agent, a job, a script or a test:

```ts
import { drizzleAdapter } from "logic-sdk/drizzle/pg";

const registry = createRegistry({
  modules: { orders },
  database: { adapter: drizzleAdapter(db) },
  services: { mailer },
});

const caller = registry.as({ user: { id: "ana" } });
await caller.run(orders.placeOrder, { items });
```

Your modules stay the same on every host. Each host adds its registry and entry file: see [one app on Node, Workers and Next.js](https://github.com/fprl/logic-sdk/tree/main/examples/shop).

## What you get

- **One transaction across modules.** A failure anywhere rolls back everything.
- **Events after commit.** Listeners run as jobs, with retries, only after the data is saved.
- **Durable workflows.** A workflow sleeps for days, waits for people and continues after a restart. Its runs stay in your database.
- **Policies on every call.** `authorize` runs for a route, an AI agent, a job and a nested call alike.
- **Typed errors.** Declare each error once. Callers switch on its code.
- **Any schema library.** Zod, Valibot, ArkType or any other Standard Schema library types the inputs, outputs and events.
- **Tests without mocks.** Each test runs on a real database, in a transaction that rolls back.
- **Zero runtime dependencies.** The one dependency, `@standard-schema/spec`, ships types only. The AI, oRPC and Drizzle integrations use the copies you already have, as optional peers.
- **No magic.** No decorators, classes, codegen or build step.

## Adapters

| Import | For |
|---|---|
| `logic-sdk/drizzle/pg`, `logic-sdk/drizzle/sqlite` | The database, and jobs in a table |
| `logic-sdk/postgres`, `logic-sdk/sqlite` | Jobs in a table, with any ORM |
| `logic-sdk/cloudflare` | Cloudflare Queues and Cron Triggers |
| `logic-sdk/node` | `work(registry)`: jobs and crons in a long-running process |
| `logic-sdk/ai` | Your functions as AI SDK tools |
| `logic-sdk/orpc` | Your functions as oRPC procedures |
| `logic-sdk/fetch` | An error as an HTTP response |
| `logic-sdk/testing` | Tests that roll back, with a fixed clock |

## CLI

```sh
npx logic-sdk list               # every function, its kind and policy
npx logic-sdk show orders.place  # what one function takes, runs, emits and fails with
npx logic-sdk graph              # which module runs what, and who listens to each event
```

## Skill for coding agents

The package ships a skill for coding agents: `node_modules/logic-sdk/skills/logic-sdk/SKILL.md`. It tells the agent where each piece goes.

## Docs

[logic-sdk.dev](https://logic-sdk.dev) has the [quickstart](https://logic-sdk.dev/docs/quickstart), the concepts, the guides and the reference. Two example apps are in [`examples`](https://github.com/fprl/logic-sdk/tree/main/examples).

## License

MIT
