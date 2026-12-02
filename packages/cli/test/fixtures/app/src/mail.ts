import { listener } from "./init";
import * as orders from "./orders";

/** Email the customer a receipt when their order is confirmed */
export const sendReceipt = listener({ event: () => orders.confirmed, handler: async () => {} });

/** Tell staff an order is ready to pick */
export const alertStaff = listener({ event: () => orders.confirmed, handler: async () => {} });
