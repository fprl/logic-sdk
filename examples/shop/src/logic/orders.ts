import { and, desc, eq } from "drizzle-orm";
import { createSelectSchema } from "drizzle-orm/zod";
import { z } from "zod";

import { orders } from "../db/schema";
import * as catalog from "./catalog";
import { cron, error, event, fn, listener, type Db } from "./init";
import { asSystem, signedIn, staff, staffOrSystem, type User } from "./policies";

const Line = z.object({ sku: z.string(), name: z.string(), price: z.int(), quantity: z.int() });

/** What callers get back. */
const Order = createSelectSchema(orders, { items: z.array(Line) });

/** More items than `config.orders.maxItems`. */
export const tooManyItems = error({
  details: z.object({ max: z.number() }),
  message: (d) => `At most ${d.max} items per order`,
});

/** Someone changed the order first: the loser rolls back, stock included. */
export const changed = error({ kind: "conflict", message: "The order changed meanwhile" });

/** It was cancelled already. */
export const alreadyCancelled = error({ message: "The order is already cancelled" });

/** Only a placed order ships. */
export const notPlaced = error({
  details: z.object({ status: z.string() }),
  message: "The order is $status, not placed",
});

export const placed = event({
  payload: z.object({ orderId: z.uuid(), customerId: z.string(), total: z.int() }),
});

type Order = typeof orders.$inferSelect;

/** Customers see their own orders, staff see all. */
const visibleTo = (user: User) => (user.role === "staff" ? undefined : eq(orders.customerId, user.id));

/** Customers only get their own orders. */
async function findOrder(db: Db, { user, orderId }: { user: User; orderId: string }) {
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), visibleTo(user)));

  return order;
}

/** Moves an order on, only if nobody changed it since it was read: of two cancels at once, one wins. */
async function setStatus(
  db: Db,
  {
    user,
    orderId,
    previousStatus,
    status,
  }: {
    user: User;
    orderId: string;
    previousStatus: Order["status"];
    status: Order["status"];
  },
) {
  const [updated] = await db
    .update(orders)
    .set({ status })
    .where(and(eq(orders.id, orderId), eq(orders.status, previousStatus), visibleTo(user)))
    .returning();

  return updated;
}

/** Customers can cancel until it ships. Staff can cancel a shipped order too (a return). */
const canCancel = (user: User, order: Order) =>
  order.status === "placed" || (order.status === "shipped" && user.role === "staff");

/** Your own orders, newest first, with what you may do with each */
export const mine = fn({
  authorize: signedIn,
  output: z.array(Order.extend({ can: z.object({ cancel: z.boolean() }) })),
  async handler(ctx) {
    const rows = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.customerId, ctx.scope.user.id))
      .orderBy(desc(orders.createdAt));

    // The same rule cancel checks, so the UI shows the button only when it would work
    return rows.map((order) => ({ ...order, can: { cancel: canCancel(ctx.scope.user, order) } }));
  },
});

/** How many orders wait to ship. Staff, and the morning digest. */
export const toShip = fn({
  authorize: staffOrSystem,
  output: z.number(),
  async handler(ctx) {
    const rows = await ctx.db.select({ id: orders.id }).from(orders).where(eq(orders.status, "placed"));

    return rows.length;
  },
});

/** Order some products. Prices come from the catalog, never from the client. */
export const place = fn({
  input: z.object({
    items: z.array(z.object({ sku: z.string(), quantity: z.int().min(1) })).min(1),
  }),
  authorize: signedIn,
  output: Order,
  async handler(ctx, input) {
    const { maxItems } = ctx.config.orders;
    const count = input.items.reduce((sum, item) => sum + item.quantity, 0);
    if (count > maxItems) throw ctx.error(tooManyItems, { max: maxItems }); // "orders.tooManyItems"

    return ctx.db.transaction(async (tx) => {
      // Same transaction: if anything below fails, the stock comes back
      const lines = await ctx.run(catalog.reserve, { items: input.items }, { db: tx });
      const total = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);

      const rows = await tx
        .insert(orders)
        .values({ customerId: ctx.scope.user.id, items: lines, total, createdAt: ctx.now() })
        .returning();

      const order = rows[0]!; // one row in, one row back

      await ctx.emit(placed, { orderId: order.id, customerId: order.customerId, total }, { db: tx });

      return order;
    });
  },
});

/** Cancel an order and put its items back in stock */
export const cancel = fn({
  input: z.object({ orderId: z.uuid() }),
  authorize: signedIn,
  output: Order,
  async handler(ctx, { orderId }) {
    return ctx.db.transaction(async (tx) => {
      const { user } = ctx.scope;
      const order = await findOrder(tx, { user, orderId });
      if (!order) throw ctx.error.notFound(); // "orders.notFound"
      if (order.status === "cancelled") throw ctx.error(alreadyCancelled);
      if (!canCancel(user, order)) throw ctx.error.deny();

      const cancelled = await setStatus(tx, { user, orderId, previousStatus: order.status, status: "cancelled" });
      if (!cancelled) throw ctx.error(changed);

      await ctx.run(catalog.release, { items: order.items }, { db: tx });

      return cancelled;
    });
  },
});

/** Mark an order as shipped */
export const ship = fn({
  input: z.object({ orderId: z.uuid() }),
  authorize: staff,
  output: Order,
  async handler(ctx, { orderId }) {
    return ctx.db.transaction(async (tx) => {
      const { user } = ctx.scope;
      const order = await findOrder(tx, { user, orderId });
      if (!order) throw ctx.error.notFound();
      if (order.status !== "placed") throw ctx.error(notPlaced, { status: order.status });

      const updated = await setStatus(tx, { user, orderId, previousStatus: order.status, status: "shipped" });
      if (!updated) throw ctx.error(changed);

      return updated;
    });
  },
});

/** Email a receipt once the order is committed, never for one that rolled back */
export const sendReceipt = listener({
  event: () => placed,
  attempts: 3, // mail providers have bad minutes
  async handler(ctx, payload) {
    const { orderId, customerId, total } = payload;
    await ctx.services.mailer.send({
      to: customerId,
      subject: `Thanks for your order (€${(total / 100).toFixed(2)})`,
      text: `Order ${orderId} is placed. See your orders at ${ctx.config.app.url}`,
      idempotencyKey: `receipt:${ctx.event.id}`, // a job can run twice
    });
  },
});

/**
 * Weekday mornings, Madrid time, email staff how many orders wait to ship. A cron has no caller: it runs as the system,
 * by name, and what it runs checks that scope (`toShip` grants it with `staffOrSystem`).
 */
export const sendDigest = cron({
  schedule: "0 8 * * 1-5",
  timezone: "Europe/Madrid",
  scope: asSystem("orders.sendDigest"),
  async handler(ctx) {
    const waiting = await ctx.run(toShip);
    if (waiting > 0) {
      await ctx.services.mailer.send({
        to: "staff",
        subject: `${waiting} orders to ship`,
        text: `${ctx.config.app.url}/orders`,
      });
    }
  },
});
