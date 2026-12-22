import { createRegistry } from "@acme/logic/init";
import * as bookings from "@acme/logic/bookings";

export const registry = createRegistry({ modules: { bookings } });
