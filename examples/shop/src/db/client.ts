import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import { relations } from "./relations.ts";

// The database in docker-compose.yml. In your app, throw when DATABASE_URL is missing.
export const databaseUrl = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5442/postgres";

/** One pool for the process, on Node and Next.js. The Worker opens its own (shop/worker.ts), tests use PGlite. */
export const db = drizzle({ client: postgres(databaseUrl), relations });
