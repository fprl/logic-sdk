import { databaseQueue, drizzleAdapter, type DrizzlePgDatabase } from "logic-sdk/drizzle/pg";

import * as availability from "./availability";
import * as bookings from "./bookings";
import * as enquiries from "./enquiries";
import { createRegistry } from "./init";
import * as pricing from "./pricing";
import * as properties from "./properties";
import type { Services } from "./services";
import * as tasks from "./tasks";

/** The only file that imports every module. `waitUntil` for serverless hosts (the shop example shows Next.js and Workers). */
export const makeRegistry = (
  db: DrizzlePgDatabase,
  services: Services,
  options: { waitUntil?: (p: Promise<unknown>) => void } = {},
) =>
  createRegistry({
    modules: { properties, availability, pricing, enquiries, bookings, tasks },
    database: { adapter: drizzleAdapter(db) },
    jobs: { adapter: databaseQueue(), scope: { load: (_ctx, saved) => saved } },
    services,
    ...options,
  });

export type AppRegistry = ReturnType<typeof makeRegistry>;
