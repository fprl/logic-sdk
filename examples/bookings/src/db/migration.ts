import { readFileSync } from "node:fs";
import { jobsSchema, workflowsSchema } from "logic-sdk/drizzle/pg";

const appSchema = readFileSync(new URL("./migrate.sql", import.meta.url), "utf8");
export const migration = appSchema + jobsSchema + workflowsSchema;
