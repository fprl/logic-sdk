import { sql, type AnyRelations, type EmptyRelations, type SQL } from "drizzle-orm";
import { bigserial, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, type PgAsyncDatabase, type PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { StoredJob, ReadWrite, SqlDatabase, WorkflowFailure, WorkflowRunStatus } from "../core/types.ts";
import type { StepKind, StepStatus } from "../core/workflows.ts";
import { causes } from "../core/errors.ts";

/** Anything with Drizzle's `transaction(fn)` and `execute(sql)`: a database or a transaction (nested = savepoint). */
interface Transactional {
  transaction<T>(fn: (tx: any) => Promise<T>, config?: any): Promise<T>;
  execute(query: SQL, mode: "objects"): PromiseLike<Record<string, unknown>[]>;
}

/** Drizzle's transaction for a database. Nested `transaction` calls on it are savepoints. */
type Transaction<Db extends Transactional> = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * What mutations get: the transaction minus `transaction`, since a savepoint that rolled back would still send the
 * events and calls made inside it. Type helpers with it: `type Tx = DrizzleTx<typeof db>`. A type-level guard.
 */
export type DrizzleTx<Db extends Transactional> = Omit<Transaction<Db>, "transaction">;

/** What queries get: the database minus write methods. A type-level guard, not a runtime one. */
export type DrizzleReader<Db> = Omit<
  Db,
  "insert" | "update" | "delete" | "execute" | "transaction" | "batch" | "refreshMaterializedView"
>;

/** Any Postgres Drizzle database with interactive transactions, whatever the driver. `R`: your relations, for `ctx.db.query`. */
export type DrizzlePgDatabase<R extends AnyRelations = EmptyRelations> = PgAsyncDatabase<PgQueryResultHKT, R>;

/**
 * Your database in `Config`: `db: DrizzleDb`. Queries get a `DrizzleReader`, mutations the transaction. It takes any
 * Postgres driver with interactive transactions, so tests can use PGlite and production postgres.js. With relational
 * queries (`ctx.db.query`), pass your relations: `DrizzleDb<DrizzlePgDatabase<typeof relations>>`.
 * `DrizzleDb<typeof db>` pins one driver's types, such as its raw results.
 */
export type DrizzleDb<Db extends Transactional = DrizzlePgDatabase> = ReadWrite<DrizzleReader<DrizzleTx<Db>>, DrizzleTx<Db>>;

/**
 * Use a Drizzle database for mutations. Needs a driver with async interactive transactions: node-postgres, postgres.js,
 * PGlite, Neon websocket, Hyperdrive. Not D1 or HTTP drivers. SQLite has its own adapter, `logic-sdk/drizzle/sqlite`.
 * The types reject SQLite and libsql databases here.
 */
export function drizzleAdapter<Db extends Transactional>(
  db: Db,
): SqlDatabase<Db, Transaction<Db>> { // the whole transaction, for `nest`; mutations see it as a DrizzleTx
  return {
    db,
    transaction: (fn) => db.transaction(fn),
    nest: (tx) => drizzleAdapter(tx), // the test registry's savepoints
    retryable: (e) => RETRYABLE.has(sqlState(e) ?? ""),
    query: async (client: Transactional, text, params) => client.execute(toSql(text, params), "objects"),
  };
}

/** SQL text with `$1` parameters as a Drizzle query. Splitting on a captured number leaves them at the odd places. */
const toSql = (text: string, params: unknown[]) =>
  sql.join(text.split(/\$(\d+)/).map((part, i) => (i % 2 ? sql.param(params[Number(part) - 1]) : sql.raw(part))));

/** Postgres: serialization_failure, deadlock_detected. The transaction lost a race; running it again is the fix. */
const RETRYABLE = new Set(["40001", "40P01"]);

/** The SQLSTATE of a driver error, also when Drizzle wraps it (`DrizzleQueryError.cause`). Use it to map constraints. */
export function sqlState(error: unknown): string | undefined {
  for (const e of causes(error)) if ("code" in e && typeof e.code === "string") return e.code;
  return undefined;
}

/**
 * The table behind `databaseQueue` and `outbox` (Postgres), Laravel's `jobs`. Re-export it from your schema so
 * drizzle-kit adds it to your migrations: `export { jobsTable } from "logic-sdk/drizzle/pg";`. One row per pending job;
 * done rows are deleted, failed ones stay so you can query them and `retry` them.
 */
export const jobsTable = pgTable(
  "logic_jobs",
  {
    /** The job id: `<listener id>@<event id>`, `<cron id>@<minute>`, or `<function id>@<uuid>`. */
    id: text("id").primaryKey(),
    job: jsonb("job").$type<StoredJob>().notNull(),
    /** `failed`: out of attempts, or a rule said no. Retrying is your call (`registry.jobs.retry(id)`). */
    status: text("status").$type<"pending" | "failed">().notNull().default("pending"),
    /** Incremented when a runner claims it, so a crash still uses an attempt. */
    attempts: integer("attempts").notNull().default(0),
    /** Due from then on. While claimed: when the lease ends and a sweep may take it over. */
    availableAt: timestamp("available_at", { withTimezone: true }).notNull().defaultNow(),
    /** The claim that owns it: a new one each time it's claimed, like SQS's receipt handle. Only it can finish the job. */
    receipt: text("receipt"),
    /** When the claim that owns it started: set while a try runs, empty while it waits (first, or after a backoff). */
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    /** The last failure, with its stack. */
    lastError: text("last_error"),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    /**
     * One waiting row per key: a scheduled call's `replace` key (`<function id>@<sha-256 of its input>`), which a newer
     * call replaces, or a listener's `unique` value (`<listener id>@<value>`), which drops later ones.
     */
    uniqueKey: text("unique_key"),
    /** Its listener's `key`, `<listener id>@<key>`: rows with the same one run one at a time, by `seq`. */
    orderKey: text("order_key"),
    /** The insert order, for `orderKey`. */
    seq: bigserial("seq", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("logic_jobs_due").on(t.availableAt).where(sql`${t.status} = 'pending'`),
    // one waiting row per key: a claimed row (attempts > 0) has started, so a newer one doesn't touch it
    uniqueIndex("logic_jobs_unique").on(t.uniqueKey).where(sql`status = 'pending' and attempts = 0`),
    // a key's open rows, for the first of each
    index("logic_jobs_order").on(t.orderKey, t.seq).where(sql`status = 'pending'`),
    // `registry.jobs.failed()` pages newest first by (failed_at, id)
    index("logic_jobs_failed").on(t.failedAt, t.id).where(sql`status = 'failed'`),
  ],
);

/**
 * The cron runs already ticked, so a minute ticked twice (several servers, a redelivered trigger) runs once, like
 * Solid Queue's recurring executions. Re-export it next to `jobsTable` when you have crons. Rows older than a day go.
 */
export const cronRunsTable = pgTable("logic_cron_runs", {
  /** The cron job's id, `<cron id>@<minute>`. */
  id: text("id").primaryKey(),
  ranAt: timestamp("ran_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("logic_cron_runs_ran_at").on(t.ranAt)]);

const workflowTime = (name: string) => timestamp(name, { withTimezone: true });
export const workflowRunsTable = pgTable("logic_workflow_runs", {
  workflow: text("workflow").notNull(),
  runId: text("run_id").notNull(),
  status: text("status").$type<WorkflowRunStatus>().notNull(),
  input: jsonb("input").$type<unknown>(),
  output: jsonb("output").$type<unknown>(),
  error: jsonb("error").$type<WorkflowFailure>(),
  scope: jsonb("scope").$type<object>().notNull(),
  depth: integer("depth").notNull(),
  waitingFor: text("waiting_for"),
  waitStep: text("wait_step"),
  deadline: workflowTime("deadline"),
  availableAt: workflowTime("available_at"),
  receipt: text("receipt"),
  claimedAt: workflowTime("claimed_at"),
  createdAt: workflowTime("created_at").notNull(),
  finishedAt: workflowTime("finished_at"),
}, (t) => [
  primaryKey({ columns: [t.workflow, t.runId] }),
  index("logic_workflow_runs_due").on(t.availableAt, t.createdAt, t.workflow, t.runId)
    .where(sql`status IN ('waiting', 'running') AND available_at IS NOT NULL`),
]);

export const workflowStepsTable = pgTable("logic_workflow_steps", {
  workflow: text("workflow").notNull(),
  runId: text("run_id").notNull(),
  step: text("step").notNull(),
  kind: text("kind").$type<StepKind>().notNull(),
  fn: text("fn"),
  wait: text("wait"),
  inputHash: text("input_hash"),
  status: text("status").$type<StepStatus>().notNull(),
  attempts: integer("attempts").notNull(),
  maxAttempts: integer("max_attempts").notNull(),
  result: jsonb("result").$type<unknown>(),
  error: jsonb("error").$type<unknown>(),
  stepId: text("step_id"),
  reservationReceipt: text("reservation_receipt"),
  createdAt: workflowTime("created_at").notNull(),
  finishedAt: workflowTime("finished_at"),
}, (t) => [primaryKey({ columns: [t.workflow, t.runId, t.step] })]);

export const workflowInboxTable = pgTable("logic_workflow_inbox", {
  workflow: text("workflow").notNull(),
  runId: text("run_id").notNull(),
  seq: integer("seq").notNull(),
  wait: text("wait").notNull(),
  value: jsonb("value").$type<object>().notNull(),
}, (t) => [primaryKey({ columns: [t.workflow, t.runId, t.seq] })]);
