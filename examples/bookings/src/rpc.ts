import { toORPCProcedure } from "logic-sdk/orpc";

import * as availability from "./logic/availability";
import * as bookings from "./logic/bookings";
import * as enquiries from "./logic/enquiries";
import * as pricing from "./logic/pricing";
import * as properties from "./logic/properties";
import * as tasks from "./logic/tasks";

/** The API: every function a client may call, in one place. The rest are internal: other modules run them. */
export const router = {
  availability: { block: toORPCProcedure(availability.block), check: toORPCProcedure(availability.check) },
  bookings: {
    request: toORPCProcedure(bookings.request),
    confirm: toORPCProcedure(bookings.confirm),
    cancel: toORPCProcedure(bookings.cancel),
    checkout: toORPCProcedure(bookings.checkout),
    get: toORPCProcedure(bookings.get),
  },
  enquiries: { create: toORPCProcedure(enquiries.create), list: toORPCProcedure(enquiries.list) },
  pricing: { priceStay: toORPCProcedure(pricing.priceStay) },
  properties: { create: toORPCProcedure(properties.create), get: toORPCProcedure(properties.get) },
  tasks: { list: toORPCProcedure(tasks.list) },
};
