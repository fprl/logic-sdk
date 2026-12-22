import { createRegistry } from "../logic";
import * as orders from "../orders";

const config = { app: { url: "https://shop.test" }, orders: { maxItems: 10, currency: "EUR", tags: [] } };

export const registry = createRegistry({ modules: { orders }, config });
