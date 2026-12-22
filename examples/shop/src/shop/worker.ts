import { drizzle } from "drizzle-orm/postgres-js";
import { cloudflareQueue } from "logic-sdk/cloudflare";
import { drizzleAdapter, outbox } from "logic-sdk/drizzle/pg";
import postgres from "postgres";

import { relations } from "../db/relations";
import { createRegistry } from "../logic/init";
import { modules } from "../logic/modules";

// Each request builds its registry with its Hyperdrive connection.
// Its jobs go through Cloudflare Queues behind an outbox, so no job is lost between the commit and the send.
// `wrangler types` generates `Env` from `wrangler.jsonc`.
export const shopFor = (env: Env, ctx: Pick<ExecutionContext, "waitUntil">) =>
  createRegistry({
    modules,
    database: {
      adapter: drizzleAdapter(
        drizzle({ client: postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false }), relations }),
      ),
    },
    services: { mailer: { send: async (mail) => console.log("[mail]", mail) } }, // swap for Resend, Postmark...
    config: {
      app: { url: env.APP_URL },
      orders: { maxItems: Number(env.MAX_ITEMS) || 10 },
    },
    jobs: {
      adapter: outbox(cloudflareQueue(env.JOBS)),
      scope: { load: (_ctx, saved) => saved }, // Demo auth. See shop/node.ts.
    },
    waitUntil: (promise) => ctx.waitUntil(promise),
  });
