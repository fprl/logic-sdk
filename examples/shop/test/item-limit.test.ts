import { createTestRegistry } from "logic-sdk/testing";
import assert from "node:assert";
import { afterEach, beforeEach, expect, test } from "vitest";

import * as orders from "../src/logic/orders";
import { ana, memoryMailer, shop } from "./setup";

// Its own file: a test registry with other config needs its own connection.
const t = createTestRegistry(shop, {
  config: { orders: { maxItems: 2 } },
  services: { mailer: memoryMailer() },
});

beforeEach(() => t.begin());
afterEach(() => t.rollback());

test("at the limit, the order goes through", async () => {
  const order = await t.as(ana).run(orders.place, { items: [{ sku: "mug", quantity: 2 }] });
  expect(order.status).toBe("placed");
});

test("over the limit, the customer sees why", async () => {
  const result = await t.as(ana).try(orders.place, { items: [{ sku: "mug", quantity: 3 }] });

  assert(!result.ok);
  expect(result.error.code).toBe("orders.tooManyItems");
  expect(result.error.message).toBe("At most 2 items per order");
});
