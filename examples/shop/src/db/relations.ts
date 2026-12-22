import { defineRelations } from "drizzle-orm";

import * as schema from "./schema.ts";

/** Gives `db.query` its tables. */
export const relations = defineRelations(schema);
