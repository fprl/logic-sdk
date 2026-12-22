import { serve } from "@hono/node-server";
import { RPCHandler } from "@orpc/server/fetch";
import { Hono } from "hono";
import { work } from "logic-sdk/node";

import { db } from "./db/client";
import type { Role, Scope } from "./logic/policies";
import { makeRegistry } from "./logic/registry";
import { memoryPayments } from "./logic/services";
import { router } from "./rpc";

// One registry for the process: a long-lived Node server shares the pool and the definitions.
const registry = makeRegistry(db, {
  mailer: { send: async (m) => console.log("[mail]", m) }, // swap for Resend, Postmark...
  payments: memoryPayments(), // swap for Stripe
});

const stop = work(registry);

process.on("SIGTERM", async () => {
  await stop();
  process.exit(0);
});

// Demo auth: `x-user: ana:owner`. Put your real auth here (Better Auth, Clerk, a session cookie...).
function scopeOf(req: Request): Scope {
  const [id, role] = req.headers.get("x-user")?.split(":") ?? [];

  return {
    actor: id && role ? { id, role: role as Role } : null,
    accountId: req.headers.get("x-account") ?? "acc_1",
    locale: req.headers.get("accept-language")?.slice(0, 2) ?? "en",
    requestId: crypto.randomUUID(),
  };
}

const app = new Hono();

// The API in src/rpc.ts, with a typed client for your frontend: createORPCClient<RouterClient<typeof router>>(new RPCLink({ url: "/rpc" }))
const rpc = new RPCHandler(router);

app.all("/rpc/*", async (c) => {
  const { response } = await rpc.handle(c.req.raw, {
    prefix: "/rpc",
    context: { caller: registry.as(scopeOf(c.req.raw)) },
  });

  return response ?? c.notFound();
});

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, (info) =>
  console.log(`http://localhost:${info.port}`),
);
