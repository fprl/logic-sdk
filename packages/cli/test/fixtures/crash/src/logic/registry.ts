import { init } from "logic-sdk";
import * as orders from "../orders";

export const registry = init().createRegistry({ modules: { orders } });
