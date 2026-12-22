import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

/** Real Postgres only: migrate once per run, before test files start in parallel. */
export default async function setup() {
  const url = process.env.DATABASE_URL;
  if (!url) return;

  const sql = postgres(url, { onnotice: () => {} });
  await migrate(drizzle({ client: sql }), { migrationsFolder: "src/db/migrations" });
  await sql.end();
}
