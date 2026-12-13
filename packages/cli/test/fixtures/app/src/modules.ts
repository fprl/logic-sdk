import * as mail from "./mail";
import * as orders from "./orders";
import * as stock from "./stock";

export const modules = { stock, orders, mail };
export const ordersOnly = { orders };
