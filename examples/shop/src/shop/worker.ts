import { drizzle } from "drizzle-orm/postgres-js";
import { cloudflareQueue } from "logic-sdk/cloudflare";
import { drizzleAdapter, outbox } from "logic-sdk/drizzle/pg";
import postgres from "postgres";
import * as catalog from "../logic/catalog";
import { createRegistry } from "../logic/init";
import * as orders from "../logic/orders";

// Workers: the env arrives per request, so the registry is built per request, on this request's Hyperdrive connection.
// Its jobs run through Cloudflare Queues, behind an outbox so none is lost between commit and send. `Env` comes from
// wrangler.jsonc: `wrangler types`.
export const shopFor = (env: Env, ctx: Pick<ExecutionContext, "waitUntil">) =>
  createRegistry({
    modules: { catalog, orders },
    database: { adapter: drizzleAdapter(drizzle({ client: postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false }) })) },
    services: { mailer: { send: async (mail) => console.log("[mail]", mail) } }, // swap for Resend, Postmark...
    config: {
      app: { url: env.APP_URL },
      orders: { maxItems: Number(env.MAX_ITEMS) || 10 },
    },
    jobs: {
      adapter: outbox(cloudflareQueue(env.JOBS)),
      scope: { load: (_ctx, saved) => saved }, // demo auth: see node.ts
    },
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
