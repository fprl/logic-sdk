import { drizzle as drizzleSqlite } from "drizzle-orm/node-sqlite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import postgres from "postgres";

import * as pg from "../../src/drizzle/pg.ts";
import * as sqlite from "../../src/drizzle/sqlite.ts";
import type { SqlDatabase } from "../../src/index.ts";
import { workflowDb, type WorkflowTarget } from "./workflows.ts";

type Connection = { database: SqlDatabase; close(): Promise<void> };
export interface Connections {
  dialect: WorkflowTarget["dialect"];
  connect(): Connection;
  close(): Promise<void>;
}

const tables = "CREATE TABLE seam_items (name text NOT NULL);";

export async function sqliteConnections(): Promise<Connections> {
  const dir = mkdtempSync(join(tmpdir(), "logic-sdk-workflows-"));
  const file = join(dir, "workflows.db");
  const setup = new DatabaseSync(file);
  setup.exec(sqlite.jobsSchema + sqlite.workflowsSchema + tables);
  setup.close();
  return {
    dialect: "sqlite",
    connect() {
      let reader: DatabaseSync | undefined;
      const database = sqlite.drizzleAdapter(() => {
        const client = new DatabaseSync(file);
        reader ??= client;
        return drizzleSqlite({ client });
      });

      return {
        database,
        async close() {
          reader!.close();
        },
      };
    },
    async close() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function postgresConnections(url: string): Promise<Connections> {
  const schema = `workflows_${crypto.randomUUID().replaceAll("-", "")}`;
  const admin = postgres(url, { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE SCHEMA ${schema}`);
  const connect = () => {
    const client = postgres(url, { max: 1, onnotice: () => {}, connection: { search_path: schema } });
    return { client, database: pg.drizzleAdapter(drizzlePostgres({ client })), close: () => client.end() };
  };

  const setup = connect();
  try {
    await setup.client.unsafe(pg.jobsSchema + pg.workflowsSchema + tables);
  } finally {
    await setup.close();
  }

  return {
    dialect: "postgres",
    connect,
    async close() {
      await admin.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

export async function sqliteWorkflowDatabase() {
  const connections = await sqliteConnections();
  const { database, close } = connections.connect();
  return {
    database,
    async close() {
      await close();
      await connections.close();
    },
  };
}

type Transition = {
  claims: Record<string, unknown>[];
  reservations: Record<string, unknown>[];
  steps: Record<string, unknown>[];
  parks: Record<string, unknown>[];
};

export function watchTransactions(
  database: SqlDatabase,
  dialect: WorkflowTarget["dialect"],
  hooks: {
    beforeCommit?(change: Transition, tx: unknown): void | Promise<void>;
    afterCommit?(change: Transition): void | Promise<void>;
  },
): SqlDatabase {
  const { query } = workflowDb(database, dialect);
  const writtenHere = dialect === "postgres" ? " where xmin = pg_current_xact_id_if_assigned()::xid" : "";
  const runs = (tx: unknown, local = false) =>
    query(
      "select workflow, run_id, status, receipt, waiting_for from logic_workflow_runs" + (local ? writtenHere : ""),
      [],
      tx,
    );

  const steps = (tx: unknown, local = false) =>
    query(
      "select workflow, run_id, step, status, attempts, step_id from logic_workflow_steps" + (local ? writtenHere : ""),
      [],
      tx,
    );

  const sameRun = (x: Record<string, unknown>, y: Record<string, unknown>) =>
    x.run_id === y.run_id && x.workflow === y.workflow;

  return {
    ...database,
    async transaction(fn) {
      let change: Transition | undefined;
      const result = await database.transaction(async (tx) => {
        const before = await runs(tx);
        const oldSteps = await steps(tx);
        const result = await fn(tx);
        const after = await runs(tx, true);
        const changed = (await steps(tx, true)).filter(
          (step) =>
            !oldSteps.some(
              (old) =>
                sameRun(old, step) &&
                old.step === step.step &&
                old.status === step.status &&
                old.attempts === step.attempts,
            ),
        );

        change = {
          claims: after.filter(
            (row) =>
              row.status === "running" && !before.some((old) => sameRun(old, row) && old.receipt === row.receipt),
          ),
          parks: after.filter(
            (row) =>
              row.status === "waiting" &&
              row.waiting_for !== null &&
              before.some((old) => sameRun(old, row) && old.status === "running"),
          ),
          reservations: changed.filter((step) => step.status === "in_flight"),
          steps: changed,
        };

        await hooks.beforeCommit?.(change, tx);
        return result;
      });

      await hooks.afterCommit?.(change!);
      return result;
    },
  };
}
