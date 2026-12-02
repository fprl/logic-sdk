import { readFile } from "node:fs/promises";
import postgres from "postgres";

/**
 * The Workers tests run on real Postgres behind Hyperdrive, as in production: CI sets DATABASE_URL, and locally
 * `bun run test:pg` uses the Docker one. Their requests commit, so they get a database of their own, made fresh each run.
 */
export default async function setup() {
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = "/shop_workers_test"; // the name vitest.config.ts points Hyperdrive at

  const admin = postgres(process.env.DATABASE_URL!, { max: 1, onnotice: () => {} });
  await admin`drop database if exists shop_workers_test with (force)`;
  await admin`create database shop_workers_test`;

  const db = postgres(url.toString(), { max: 1, onnotice: () => {} });
  await db.unsafe(await readFile("src/db/migrate.sql", "utf8")).simple();
  await db.end();

  return async () => {
    await admin`drop database if exists shop_workers_test with (force)`;
    await admin.end();
  };
}
