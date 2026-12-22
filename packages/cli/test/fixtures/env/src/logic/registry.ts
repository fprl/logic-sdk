import { createRegistry } from "../logic";
import * as orders from "../orders";

export const registry = createRegistry({ modules: { orders } });
