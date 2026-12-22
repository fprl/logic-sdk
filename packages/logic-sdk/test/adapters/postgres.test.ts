import { PGlite } from "@electric-sql/pglite";
import { expect, test } from "bun:test";
import { getTableConfig } from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import {
  cronRunsTable,
  drizzleAdapter,
  jobsTable,
  workflowInboxTable,
  workflowRunsTable,
  workflowStepsTable,
} from "../../src/drizzle/pg.ts";
import type { SqlDatabase } from "../../src/index.ts";
import { databaseQueue, jobsSchema, outbox, workflowsSchema } from "../../src/postgres.ts";
import { jobsTableSuite } from "../conformance/jobs-table.suite.ts";
import { workflowCallersSuite } from "../conformance/workflow-callers.suite.ts";
import { workflowDeliverySuite } from "../conformance/workflow-delivery.suite.ts";
import { workflowInterpreterSuite } from "../conformance/workflow-interpreter.suite.ts";
import { postgresConnections } from "../support/workflow-connections.ts";
import type { WorkflowTarget } from "../support/workflows.ts";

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

const url = process.env.DATABASE_URL;
jobsTableSuite(
  "Postgres jobs table with a workflow registered",
  {
    ...postgresTarget,
    async open() {
      if (url) {
        const client = await openPostgres(url, true);
        return { database: drizzleAdapter(drizzlePostgres({ client })), close: () => client.end() };
      }

      const client = await openPglite(true);
      return { database: drizzleAdapter(drizzlePglite({ client })), close: () => client.close() };
    },
  },
  { withWorkflow: true, once: true },
);

if (url) {
  jobsTableSuite(
    "Raw postgres.js binding and JSON",
    {
      ...postgresTarget,
      async open() {
        const client = await openPostgres(url);
        const transaction = <T>(work: (tx: postgres.TransactionSql) => Promise<T>) => client.begin(work) as Promise<T>;
        const database: SqlDatabase = {
          db: Object.assign(client, { transaction }),
          transaction,
          query: (on, text, params) => on.unsafe(text, params),
        };

        return { database, close: () => client.end() };
      },
    },
    { probes: true },
  );
}

test("Postgres jobs and workflow DDL match the Drizzle tables", async () => {
  const client = await openPglite(true);
  try {
    for (const table of [jobsTable, cronRunsTable, workflowRunsTable, workflowStepsTable, workflowInboxTable]) {
      const { name, columns, primaryKeys, indexes } = getTableConfig(table);
      const actual = await client.query(
        `select attname as name, format_type(atttypid, atttypmod) as type, attnotnull as required, atthasdef as defaulted
         from pg_attribute where attrelid = $1::regclass and attnum > 0 order by attnum`,
        [name],
      );

      expect(actual.rows).toEqual(
        columns.map((c) => ({
          name: c.name,
          type: c.getSQLType().replace("bigserial", "bigint"),
          required: c.notNull,
          defaulted: c.hasDefault,
        })),
      );

      const keys = await client.query(
        `select indexrelid::regclass::text as name, indisunique as "unique", (indpred is not null) as partial,
           array(select pg_get_indexdef(indexrelid, n, false) from generate_series(1, indnkeyatts) n) as columns
         from pg_index where indrelid = $1::regclass order by 1`,
        [name],
      );

      const primary = primaryKeys[0]?.columns ?? columns.filter((c) => c.primary);
      expect(keys.rows).toEqual(
        [
          { name: name + "_pkey", unique: true, partial: false, columns: primary.map((c) => c.name) },
          ...indexes.map(({ config }) => ({
            name: config.name!,
            unique: config.unique,
            partial: Boolean(config.where),
            columns: config.columns.map((c) => ("name" in c ? c.name : null)),
          })),
        ].sort((a, b) => a.name.localeCompare(b.name)),
      );
    }
  } finally {
    await client.close();
  }
});

const workflowTarget: WorkflowTarget = {
  dialect: "postgres",
  databaseQueue,
  outbox,
  async open() {
    if (url) {
      const connections = await postgresConnections(url);
      const peer = connections.connect();
      return {
        database: peer.database,
        async close() {
          await peer.close();
          await connections.close();
        },
      };
    }

    const client = new PGlite();
    await client.exec(jobsSchema + workflowsSchema + "CREATE TABLE seam_items (name text NOT NULL)");
    return { database: drizzleAdapter(drizzlePglite({ client })), close: () => client.close() };
  },
};

workflowCallersSuite("Postgres workflow callers", workflowTarget);
workflowInterpreterSuite("Postgres workflow interpreter", workflowTarget);
workflowDeliverySuite("Postgres workflow delivery", workflowTarget);
