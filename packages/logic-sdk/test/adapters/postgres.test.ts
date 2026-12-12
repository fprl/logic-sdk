import { workflowStoreSuite } from "../conformance/workflow-store.suite.ts";
import { workflowCallersSuite } from "../conformance/workflow-callers.suite.ts";
import { workflowInterpreterSuite } from "../conformance/workflow-interpreter.suite.ts";
import { workflowDeliverySuite } from "../conformance/workflow-delivery.suite.ts";
import type { WorkflowTarget } from "../support/workflows.ts";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { expect, test } from "bun:test";
import postgres from "postgres";
import { cronRunsTable, drizzleAdapter, jobsTable, workflowInboxTable, workflowRunsTable, workflowStepsTable } from "../../src/drizzle/pg.ts";
import type { SqlDatabase } from "../../src/index.ts";
import { databaseQueue, jobsSchema, outbox, workflowsSchema } from "../../src/postgres.ts";
import { jobsTableSuite } from "../conformance/jobs-table.suite.ts";

const postgresTarget = { databaseQueue, outbox, param: "$1", past: "now() - interval '1 day'" };
const tables = `${jobsSchema} CREATE TABLE seam_items (name text NOT NULL);`;

async function openPglite(withWorkflow = false) {
  const client = new PGlite();
  await client.exec(tables + (withWorkflow ? workflowsSchema : ""));
  return client;
}
/** Temporary tables on one connection, so whatever database DATABASE_URL names keeps its own. */
async function openPostgres(url: string, withWorkflow = false) {
  const client = postgres(url, { max: 1, onnotice: () => {} });
  await client.unsafe((tables + (withWorkflow ? workflowsSchema : "")).replaceAll("CREATE TABLE", "CREATE TEMP TABLE"));
  return client;
}

for (const withWorkflow of [false, true]) {
  const suffix = withWorkflow ? " with a workflow registered" : "";
  jobsTableSuite(`jobs table: Drizzle on PGlite${suffix}`, {
    ...postgresTarget,
    async open() {
      const client = await openPglite(withWorkflow);
      return { database: drizzleAdapter(drizzlePglite({ client })), close: () => client.close() };
    },
  }, { withWorkflow });
}

// PGlite takes parameters a wire-protocol driver encodes differently (JSON, numbers): CI runs these on real Postgres
const url = process.env.DATABASE_URL;
if (url) {
  jobsTableSuite("jobs table: postgres.js, no ORM", {
    ...postgresTarget,
    async open() {
      const client = await openPostgres(url);
      const database: SqlDatabase = {
        db: client,
        transaction: (fn) => client.begin(fn) as Promise<any>, // postgres.js types it for returning an array of queries
        query: (on, text, params) => on.unsafe(text, params),
      };
      return { database, close: () => client.end() };
    },
  });

  for (const withWorkflow of [false, true]) {
    const suffix = withWorkflow ? " with a workflow registered" : "";
    jobsTableSuite(`jobs table: Drizzle on postgres.js${suffix}`, {
      ...postgresTarget,
      async open() {
        const client = await openPostgres(url, withWorkflow);
        return { database: drizzleAdapter(drizzlePostgres({ client })), close: () => client.end() };
      },
    }, { withWorkflow });
  }
}

test("jobsSchema is the table Drizzle users re-export", async () => {
  const client = await openPglite();
  for (const table of [jobsTable, cronRunsTable]) {
    const { name, columns, indexes } = getTableConfig(table);
    const real = await client.query<{ name: string; type: string; required: boolean; defaulted: boolean }>(
      `select attname as name, format_type(atttypid, atttypmod) as type, attnotnull as required, atthasdef as defaulted
       from pg_attribute where attrelid = $1::regclass and attnum > 0 order by attnum`,
      [name],
    );
    expect(real.rows).toEqual(
      // a serial is its integer type with a sequence as its default: Postgres reports the type
      columns.map((c) => ({ name: c.name, type: c.getSQLType().replace("bigserial", "bigint"), required: c.notNull, defaulted: c.hasDefault })),
    );
    const made = await client.query<{ name: string; unique: boolean }>(
      `select c.relname as name, i.indisunique as unique from pg_index i join pg_class c on c.oid = i.indexrelid
       where i.indrelid = $1::regclass and not i.indisprimary order by 1`,
      [name],
    );
    expect(made.rows).toEqual(indexes.map((i) => ({ name: i.config.name!, unique: i.config.unique })).sort((a, b) => (a.name < b.name ? -1 : 1)));
  }
  await client.close();
});

test("phase 2: Postgres workflow DDL matches the Drizzle tables", async () => {
  const client = new PGlite();
  try {
    await client.exec(workflowsSchema);
    for (const table of [workflowRunsTable, workflowStepsTable, workflowInboxTable]) {
      const { name, columns, indexes, primaryKeys } = getTableConfig(table);
      const actual = await client.query(
        `select attname as name, format_type(atttypid, atttypmod) as type, attnotnull as required, atthasdef as defaulted
         from pg_attribute where attrelid = $1::regclass and attnum > 0 order by attnum`, [name],
      );
      expect(actual.rows).toEqual(columns.map((column) => ({
        name: column.name, type: column.getSQLType(), required: column.notNull, defaulted: column.hasDefault,
      })));
      const keys = await client.query(
        `select indexrelid::regclass::text as name, indisprimary as primary,
                array(select pg_get_indexdef(indexrelid, n, false) from generate_series(1, indnkeyatts) n) as columns,
                pg_get_expr(indpred, indrelid) as predicate
         from pg_index where indrelid = $1::regclass order by indisprimary desc`, [name],
      );
      expect(keys.rows).toEqual([
        ...primaryKeys.map((key) => ({ name: name + "_pkey", primary: true, columns: key.columns.map((c) => c.name), predicate: null })),
        ...indexes.map(({ config }) => ({
          name: config.name, primary: false, columns: config.columns.map((c) => "name" in c ? c.name : null),
          predicate: config.where ? new PgDialect().sqlToQuery(config.where).sql : null,
        })),
      ].map((key) => key.predicate === null ? key : {
        ...key, predicate: key.predicate.replace("status IN ('waiting', 'running')", "(status = ANY (ARRAY['waiting'::text, 'running'::text]))")
          .replace(" AND available_at IS NOT NULL", " AND (available_at IS NOT NULL))").replace(/^/, "("),
      }));
    }
  } finally {
    await client.close();
  }
});

const workflowTarget: WorkflowTarget = {
  dialect: "postgres", databaseQueue, outbox,
  async open() {
    const client = await openPglite();
    await client.exec(workflowsSchema);
    return { database: drizzleAdapter(drizzlePglite({ client })), close: () => client.close() };
  },
};
workflowStoreSuite("PGlite workflow store", workflowTarget);
workflowCallersSuite("PGlite workflow callers", workflowTarget);
workflowInterpreterSuite("PGlite workflow interpreter", workflowTarget);
workflowDeliverySuite("PGlite workflow delivery", workflowTarget);
