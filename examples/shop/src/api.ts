import { Hono } from "hono";
import { isAppError, type CallerOf } from "logic-sdk";
import { toResponse } from "logic-sdk/fetch";

import * as catalog from "./logic/catalog";
import * as orders from "./logic/orders";
import type { Scope } from "./logic/policies";
import type { shop } from "./shop/node"; // only its type: every host's registry has the same modules, so the same errors

export type Api = { Variables: { caller: CallerOf<typeof shop> } };

/** Read the demo scope from the `x-user` header. Replace this with your session lookup. */
export function scopeOf(header: string | undefined): Scope {
  const [id, role] = header?.split(":") ?? [];

  return id ? { kind: "user", user: { id, role: role === "staff" ? "staff" : "customer" } } : { kind: "visitor" };
}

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
    const order = await c.var.caller.run(orders.cancel, { orderId: c.req.param("id") });

    return c.json(order);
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
