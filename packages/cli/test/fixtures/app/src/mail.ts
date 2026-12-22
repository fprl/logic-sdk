import { listener } from "./init";
import * as orders from "./orders";

/** Email the customer a receipt when their order is confirmed */
export const sendReceipt = listener({ event: () => orders.confirmed, async handler(ctx, { orderId }) {
  await ctx.emit(orders.reported, orderId);
  await ctx.schedule(orders.toShip, undefined, { delay: 0 });
  await ctx.start(orders.awaitPayment, { orderId });
} });

/** Tell staff an order is ready to pick */
export const alertStaff = listener({ event: () => orders.confirmed, handler: async () => {} });

export const report = listener({ event: () => orders.reported, async handler() {}, async failed({ schedule }) { await schedule(orders.toShip, undefined, { delay: 0 }); } });
