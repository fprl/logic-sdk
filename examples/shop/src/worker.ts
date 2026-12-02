import { Hono } from "hono";
import type { Job } from "logic-sdk";
import { handleQueue, handleScheduled } from "logic-sdk/cloudflare";
import { api, type Api } from "./api";
import type { Scope } from "./logic/policies";
import { shopFor } from "./shop/worker";

const app = new Hono<Api & { Bindings: Env }>()
  .use((c, next) => {
    // Demo auth: `x-user: ana` is a customer, `x-user: sam:staff` works here. Put your session lookup here. Never the system.
    const [id, role] = c.req.header("x-user")?.split(":") ?? [];
    const scope: Scope = id ? { kind: "user", user: { id, role: role === "staff" ? "staff" : "customer" } } : { kind: "visitor" };
    c.set("caller", shopFor(c.env, c.executionCtx).as(scope));

    return next();
  })
  .route("/", api);

export default {
  fetch: app.fetch,
  // the queue's consumer: runs each job
  async queue(batch, env, ctx) {
    const shop = shopFor(env, ctx);
    await handleQueue(shop, batch);
  },
  // every minute: the crons in code (orders.sendDigest), and what never reached the queue
  async scheduled(controller, env, ctx) {
    const shop = shopFor(env, ctx);
    await handleScheduled(shop, controller);
  },
} satisfies ExportedHandler<Env, Job>;
