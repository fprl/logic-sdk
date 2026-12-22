import { Hono } from "hono";
import { createTestRegistry } from "logic-sdk/testing";
import assert from "node:assert";
import { afterEach, beforeEach, expect, test } from "vitest";

import { api, scopeOf, type Api } from "../src/api";
import * as catalog from "../src/logic/catalog";
import * as orders from "../src/logic/orders";
import { asSystem } from "../src/logic/policies";
import { ana, guest, leo, memoryMailer, sam, shop } from "./setup";

const mailer = memoryMailer();

const t = createTestRegistry(shop, { services: { mailer }, now: new Date("2026-12-01T10:00:00Z") });

beforeEach(async () => {
  mailer.sent.length = 0;
  await t.begin();
});

afterEach(() => t.rollback());

const mug = (quantity = 1) => ({ items: [{ sku: "mug", quantity }] });

test("ana pays catalog prices, stock goes down, and the receipt goes out after commit", async () => {
  const order = await t.as(ana).run(orders.place, {
    items: [
      { sku: "mug", quantity: 2 },
      { sku: "tee", quantity: 1 },
    ],
  });

  expect(order.total).toBe(2 * 12_00 + 25_00);
  expect(order.items[0]).toEqual({ sku: "mug", name: "Logic mug", price: 12_00, quantity: 2 });
  expect(await stock("mug")).toBe(8);
  expect(mailer.sent).toEqual([
    {
      to: "ana",
      subject: "Thanks for your order (€49.00)",
      text: `Order ${order.id} is placed. See your orders at https://shop.test`,
      idempotencyKey: expect.stringMatching(/^receipt:/),
    },
  ]);
});

test("one item short: the whole order fails, nothing is taken, nothing is emailed", async () => {
  const result = await t.as(ana).try(orders.place, {
    items: [
      { sku: "mug", quantity: 1 },
      { sku: "poster", quantity: 2 },
    ],
  });

  assert(!result.ok);
  expect(result.error.code).toBe("catalog.outOfStock"); // a typed union of the codes orders.place can fail with
  expect(result.error).toMatchObject({ kind: "conflict", details: { sku: "poster" } });
  expect(await stock("mug")).toBe(10); // reserved first, rolled back with the rest
  expect(mailer.sent).toEqual([]);
});

test("an unknown product is a mistake, not a sold-out item", async () => {
  const error = await t
    .as(ana)
    .run(orders.place, { items: [{ sku: "mugg", quantity: 1 }] })
    .catch((e) => e);

  expect(error).toMatchObject({ kind: "rejected", code: "catalog.unknownProduct" });
});

test("customers cancel until it ships; staff can still cancel a shipped order", async () => {
  const { id: orderId } = await t.as(ana).run(orders.place, mug(2));
  await t.as(sam).run(orders.ship, { orderId });

  const denied = await t
    .as(ana)
    .run(orders.cancel, { orderId })
    .catch((e) => e);

  expect(denied.kind).toBe("forbidden");

  const cancelled = await t.as(sam).run(orders.cancel, { orderId });
  expect(cancelled.status).toBe("cancelled");
  expect(await stock("mug")).toBe(10); // back in stock
});

test("only staff ship, and only orders still placed; a cancelled order stays cancelled", async () => {
  const { id: orderId } = await t.as(ana).run(orders.place, mug());
  expect(
    (
      await t
        .as(ana)
        .run(orders.ship, { orderId })
        .catch((e) => e)
    ).kind,
  ).toBe("forbidden");

  await t.as(ana).run(orders.cancel, { orderId });
  expect(
    (
      await t
        .as(sam)
        .run(orders.ship, { orderId })
        .catch((e) => e)
    ).code,
  ).toBe("orders.notPlaced");

  expect(
    (
      await t
        .as(ana)
        .run(orders.cancel, { orderId })
        .catch((e) => e)
    ).code,
  ).toBe("orders.alreadyCancelled");
});

test("someone else's order doesn't exist for you", async () => {
  const { id: orderId } = await t.as(ana).run(orders.place, mug());
  const error = await t
    .as(leo)
    .run(orders.cancel, { orderId })
    .catch((e) => e);

  expect(error.code).toBe("orders.notFound");
});

test("mine says what you may do with each order, by the same rule cancel checks", async () => {
  const shipped = await t.as(ana).run(orders.place, mug());
  await t.as(sam).run(orders.ship, { orderId: shipped.id });
  await t.as(ana).run(orders.place, mug());

  const mine = await t.as(ana).run(orders.mine);
  expect(mine.map((o) => [o.status, o.can.cancel]).sort()).toEqual([
    ["placed", true],
    ["shipped", false],
  ]);
});

test("over HTTP: guests browse, but sign in to order", async () => {
  const app = new Hono<Api>()
    .use((c, next) => {
      c.set("caller", t.registry.as(scopeOf(c.req.header("x-user"))));

      return next();
    })
    .route("/", api);

  const post = (user?: string) =>
    app.request("/orders", {
      method: "POST",
      headers: { "content-type": "application/json", ...(user ? { "x-user": user } : {}) },
      body: JSON.stringify(mug()),
    });

  expect(await (await app.request("/products")).json()).toHaveLength(3);
  expect((await post()).status).toBe(403); // `authorize: signedIn` says no
  const placed = await post("ana");
  expect(placed.status).toBe(201);
  const { id } = await placed.json<{ id: string }>();

  const cancel = () => app.request(`/orders/${id}/cancel`, { method: "POST", headers: { "x-user": "ana" } });
  expect((await cancel()).status).toBe(200);
  const repeated = await cancel();
  expect(repeated.status).toBe(422);
  expect(await repeated.json()).toMatchObject({ error: { code: "orders.alreadyCancelled" } });
});

test("sam:staff gets the staff scope", () => {
  expect(scopeOf("sam:staff")).toEqual(sam);
});

const stock = async (sku: string) => {
  const products = await t.as(guest).run(catalog.list);

  return products.find((p) => p.sku === sku)!.stock;
};

test("weekday mornings, staff get a digest of what's waiting to ship", async () => {
  await t.as(ana).run(orders.place, mug());
  mailer.sent.length = 0;

  expect(await t.jobs.tick(new Date("2026-12-01T07:00:00Z"))).toEqual(["orders.sendDigest"]); // a Tuesday, 8:00 in Madrid
  expect(mailer.sent).toEqual([{ to: "staff", subject: "1 orders to ship", text: "https://shop.test/orders" }]);
  expect(await t.jobs.tick(new Date("2026-12-05T07:00:00Z"))).toEqual([]); // Saturday
});

test("the system can do only what a policy grants it: the digest, not placing orders", async () => {
  const digest = t.as(asSystem("orders.sendDigest"));
  expect(await digest.run(orders.toShip)).toBe(0);
  expect((await digest.run(orders.place, mug()).catch((e) => e)).kind).toBe("forbidden");
});
