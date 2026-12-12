import { readFileSync } from "node:fs";
import { jobsSchema, workflowsSchema } from "logic-sdk/drizzle/pg";

const appSchema = readFileSync(new URL("./migrate.sql", import.meta.url), "utf8");
const sdkSchema = (jobsSchema + workflowsSchema).replace(/CREATE (TABLE|(?:UNIQUE )?INDEX) /g, "$&IF NOT EXISTS ");

export const migration = appSchema + sdkSchema;
