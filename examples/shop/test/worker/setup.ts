import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import { seed } from "../../src/db/seed.ts";

const databaseName = "shop_workers_test";

const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : undefined;

if (url) url.pathname = `/${databaseName}`;

export const workersDatabaseUrl = url?.toString();

/** Create a fresh database for Worker tests that commit writes. */
export default async function setup() {
  const admin = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  await admin`drop database if exists ${admin(databaseName)} with (force)`;
  await admin`create database ${admin(databaseName)}`;

  const sql = postgres(workersDatabaseUrl!, { max: 1, onnotice: () => {} });
  const db = drizzle({ client: sql });
  await migrate(db, { migrationsFolder: "src/db/migrations" });
  await seed(db);
  await sql.end();

  return async () => {
    await admin`drop database if exists ${admin(databaseName)} with (force)`;
    await admin.end();
  };
}
