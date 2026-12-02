import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { work } from "logic-sdk/node";
import { api, type Api } from "./api";
import type { Scope } from "./logic/policies";
import { shop } from "./shop/node";

// One caller per request: the shop, and who is calling.
const app = new Hono<Api>()
  .use((c, next) => {
    // Demo auth: `x-user: ana` is a customer, `x-user: sam:staff` works here. Put your session lookup here. Never the system.
    const [id, role] = c.req.header("x-user")?.split(":") ?? [];
    const scope: Scope = id ? { kind: "user", user: { id, role: role === "staff" ? "staff" : "customer" } } : { kind: "visitor" };
    c.set("caller", shop.as(scope));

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
