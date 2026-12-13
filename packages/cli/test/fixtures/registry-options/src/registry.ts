import { createRegistry } from "../../app/src/init";
import { modules } from "../../app/src/modules";
import { options } from "./options";

export const registry = createRegistry(options);
export const debug = { modules };
