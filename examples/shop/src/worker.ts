import { Hono } from "hono";
import type { Job } from "logic-sdk";
import { handleQueue, handleScheduled } from "logic-sdk/cloudflare";

import { api, scopeOf, type Api } from "./api";
import { shopFor } from "./shop/worker";

const app = new Hono<Api & { Bindings: Env }>()
  .use((c, next) => {
    c.set("caller", shopFor(c.env, c.executionCtx).as(scopeOf(c.req.header("x-user"))));

    return next();
  })
  .route("/", api);

export default {
  fetch: app.fetch,
  // the queue's consumer: runs each job
  queue: (batch, env, ctx) => handleQueue(shopFor(env, ctx), batch),
  // every minute: the crons in code (orders.sendDigest), and what never reached the queue
  scheduled: (controller, env, ctx) => handleScheduled(shopFor(env, ctx), controller),
} satisfies ExportedHandler<Env, Job>;
