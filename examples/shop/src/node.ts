import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { work } from "logic-sdk/node";

import { api, scopeOf, type Api } from "./api";
import { shop } from "./shop/node";

// One caller per request: the shop, and who is calling.
const app = new Hono<Api>()
  .use((c, next) => {
    c.set("caller", shop.as(scopeOf(c.req.header("x-user"))));

    return next();
  })
  .route("/", api);

serve({ fetch: app.fetch, port: 3000 }, (info) => console.log(`http://localhost:${info.port}`));

// in this process: it takes the jobs requests commit (they answer first), the crons in code (orders.sendDigest) every
// minute, and what a crash, a retry or a delay left in the table
const stop = work(shop);

process.on("SIGTERM", async () => {
  await stop();
  process.exit(0);
});
