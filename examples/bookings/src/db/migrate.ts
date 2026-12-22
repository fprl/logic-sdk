import postgres from "postgres";

import { databaseUrl } from "./client";
import { migration } from "./migration";

const sql = postgres(databaseUrl);

await sql.unsafe(migration);
await sql.end();
console.log("migrated");
