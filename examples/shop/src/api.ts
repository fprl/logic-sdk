import { isAppError, type CallerOf } from "logic-sdk";
import { toResponse } from "logic-sdk/fetch";
import { Hono } from "hono";
import * as catalog from "./logic/catalog";
import * as orders from "./logic/orders";
import type { shop } from "./shop/node"; // only its type: every host's registry has the same modules, so the same errors

export type Api = { Variables: { caller: CallerOf<typeof shop> } };

/** The JSON API, on Node and Workers. Each host sets `caller` before these routes run. */
export const api = new Hono<Api>()
  .get("/products", async (c) => {
    const products = await c.var.caller.run(catalog.list);
    return c.json(products);
  })
  .post("/orders", async (c) => {
    const order = await c.var.caller.run(orders.place, await c.req.json());
    return c.json(order, 201);
  })
  .get("/orders", async (c) => {
    const mine = await c.var.caller.run(orders.mine);
    return c.json(mine);
  })
  .post("/orders/:id/cancel", async (c) => {
    const result = await c.var.caller.try(orders.cancel, { orderId: c.req.param("id") });
    if (result.ok) return c.json(result.value);

    switch (result.error.code) {
      case "orders.alreadyCancelled":
        return c.body(null, 204); // a retried cancel: it's done, so it isn't an error
      default:
        throw result.error;
    }
  })
  .post("/orders/:id/ship", async (c) => {
    const order = await c.var.caller.run(orders.ship, { orderId: c.req.param("id") });
    return c.json(order);
  })
  // An app error is its status and code; anything else, a bare 500, logged here, never sent.
  .onError((error, c) => {
    if (isAppError(error)) return toResponse(error);
    console.error(error);
    return c.json({ error: { kind: "internal" } }, 500);
  });
