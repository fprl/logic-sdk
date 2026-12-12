// The jobs table on SQLite (3.42 or later, for `unixepoch('subsec')`), in SQL. With Drizzle, import from
// `logic-sdk/drizzle/sqlite` instead: the same two functions, plus the table for your schema. Times are whole milliseconds since 1970, on SQLite's clock.
// Every statement returns rows: better-sqlite3's `all()` refuses one that doesn't, so one `query` fits every driver.
import type { WorkflowsSql } from "../core/workflows.ts";
import { failedStore, storedJobs, type DatabaseQueueOptions, type JobsSql, type OutboxOptions, type StoredJobs } from "./stored-jobs.ts";
import type { FailedJobs, JobsAdapter } from "../core/types.ts";

const now = `cast(unixepoch('subsec') * 1000 as integer)`;

/** The tables behind `databaseQueue` and `outbox`, for your migrations. Drizzle users re-export `jobsTable` instead. */
export const jobsSchema = `
CREATE TABLE IF NOT EXISTS logic_jobs (
  id text PRIMARY KEY NOT NULL,
  job text NOT NULL CONSTRAINT logic_jobs_no_workflow CHECK (job ->> 'kind' <> 'workflow'),
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  available_at integer NOT NULL DEFAULT (${now}),
  receipt text,
  claimed_at integer,
  last_error text,
  failed_at integer,
  unique_key text,
  order_key text,
  created_at integer NOT NULL DEFAULT (${now})
);
CREATE INDEX IF NOT EXISTS logic_jobs_due ON logic_jobs (available_at) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS logic_jobs_unique ON logic_jobs (unique_key) WHERE status = 'pending' and attempts = 0;
CREATE INDEX IF NOT EXISTS logic_jobs_order ON logic_jobs (order_key) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS logic_jobs_failed ON logic_jobs (failed_at, id) WHERE status = 'failed';
CREATE TABLE IF NOT EXISTS logic_cron_runs (
  id text PRIMARY KEY NOT NULL,
  ran_at integer NOT NULL DEFAULT (${now})
);
CREATE INDEX IF NOT EXISTS logic_cron_runs_ran_at ON logic_cron_runs (ran_at);
`;

const mine = `id = ? AND receipt = ? AND status = 'pending'`;
const inSeconds = `${now} + cast(? * 1000 as integer)`;
/**
 * A row may run when it has started already (one per key: a retry backing off), or when no other open row of its key
 * started or came before it (`rowid`, the insert order). A failed row put back by `retry(id)` waits behind one that started.
 */
const firstOfKey = `(order_key IS NULL OR attempts > 0 OR NOT EXISTS (
  SELECT 1 FROM logic_jobs o WHERE o.order_key = logic_jobs.order_key AND o.status = 'pending' AND o.id <> logic_jobs.id AND (o.rowid < logic_jobs.rowid OR o.attempts > 0)))`;

export const workflowsSchema = `
CREATE TABLE IF NOT EXISTS logic_workflow_runs (
  workflow text NOT NULL,
  run_id text NOT NULL,
  status text NOT NULL,
  input text,
  output text,
  error text,
  scope text NOT NULL,
  depth integer NOT NULL,
  waiting_for text,
  wait_step text,
  deadline integer,
  available_at integer,
  receipt text,
  claimed_at integer,
  created_at integer NOT NULL,
  finished_at integer,
  PRIMARY KEY (workflow, run_id)
);
CREATE INDEX IF NOT EXISTS logic_workflow_runs_due ON logic_workflow_runs (available_at, created_at, workflow, run_id)
  WHERE status IN ('waiting', 'running') AND available_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS logic_workflow_steps (
  workflow text NOT NULL,
  run_id text NOT NULL,
  step text NOT NULL,
  kind text NOT NULL,
  fn text,
  wait text,
  input_hash text,
  status text NOT NULL,
  attempts integer NOT NULL,
  max_attempts integer NOT NULL,
  result text,
  error text,
  step_id text,
  reservation_receipt text,
  created_at integer NOT NULL,
  finished_at integer,
  PRIMARY KEY (workflow, run_id, step)
);
CREATE TABLE IF NOT EXISTS logic_workflow_inbox (
  workflow text NOT NULL,
  run_id text NOT NULL,
  seq integer NOT NULL,
  wait text NOT NULL,
  value text NOT NULL,
  PRIMARY KEY (workflow, run_id, seq)
);
`;

const workflowKey = "workflow = ? AND run_id = ?";
const ownedWorkflow = `${workflowKey} AND status = 'running' AND receipt = ?`;
const workflowNow = `coalesce(?, ${now})`;
const clearWait = "waiting_for = NULL, wait_step = NULL, deadline = NULL";
const releaseWorkflow = "receipt = NULL, claimed_at = NULL";
const parkWorkflow = `WITH timer(at) AS (VALUES (?))
  UPDATE logic_workflow_runs SET status = 'waiting', available_at = timer.at, ${releaseWorkflow}
  FROM timer WHERE ${ownedWorkflow} AND timer.at IS NOT NULL RETURNING run_id`;
const cancelWorkflow = `status = 'cancelled', output = NULL, error = NULL, available_at = NULL, ${clearWait}, ${releaseWorkflow}`;

// BEGIN IMMEDIATE has already taken the writer lock when any transition samples its clock.
const terminalWorkflow = (changes: string, hasValue = true) => `
  WITH args AS (SELECT ? AS workflow, ? AS run_id, ? AS receipt, ${hasValue ? "? AS value, " : ""}${workflowNow} AS at)
  UPDATE logic_workflow_runs SET ${changes}, finished_at = args.at FROM args
  WHERE logic_workflow_runs.workflow = args.workflow AND logic_workflow_runs.run_id = args.run_id
    AND status = 'running' AND logic_workflow_runs.receipt = args.receipt RETURNING run_id`;

const workflowStatements: WorkflowsSql = {
  drainDue: `SELECT workflow, run_id, available_at AS at, available_at AS ms
    FROM logic_workflow_runs WHERE status IN ('waiting', 'running') AND available_at <= ?
    ORDER BY available_at, workflow, run_id`,
  insertRun: `
    INSERT INTO logic_workflow_runs (workflow, run_id, input, scope, depth, status, available_at, created_at)
    SELECT ?, ?, ?, ?, ?, 'waiting', sampled.at, sampled.at FROM (SELECT ${workflowNow} AS at) AS sampled WHERE true
    ON CONFLICT (workflow, run_id) DO NOTHING RETURNING run_id`,
  getRun: `SELECT * FROM logic_workflow_runs WHERE ${workflowKey}`,
  lockRun: `SELECT * FROM logic_workflow_runs WHERE ${workflowKey}`,
  lockOwnedRun: `SELECT 1 FROM logic_workflow_runs WHERE ${ownedWorkflow}`,
  lockDueRun: `SELECT * FROM logic_workflow_runs
    WHERE status IN ('waiting', 'running') AND available_at <= ?
    ORDER BY available_at, created_at, workflow, run_id LIMIT 1`,
  compareDue: `WITH times(job, run, job_created, run_created) AS (VALUES (?, ?, ?, ?))
    SELECT CASE WHEN (job, job_created) < (run, run_created) THEN -1
      WHEN (job, job_created) > (run, run_created) THEN 1 ELSE 0 END AS ordering FROM times`,
  clock: `SELECT ${workflowNow} AS now`,
  clockFacts: `WITH times(now, available_at, deadline) AS (VALUES (?, ?, ?))
    SELECT available_at <= now AS due, now < deadline AS before_deadline FROM times`,
  addDelay: `WITH times(now, us) AS (VALUES (?, round(CAST(? AS REAL) * 1000000)))
    SELECT CASE WHEN us <= (8640000000000000 - now) * 1000.0
      THEN now + (CAST(us AS INTEGER) + 999) / 1000 END AS at FROM times`,
  sleepAt: `SELECT max(?, ?) AS at`,
  loadReplay: `SELECT input, scope, depth, created_at FROM logic_workflow_runs WHERE ${ownedWorkflow}`,
  listSteps: `SELECT * FROM logic_workflow_steps WHERE ${workflowKey}`,
  inFlight: `SELECT step FROM logic_workflow_steps WHERE ${workflowKey} AND status = 'in_flight'`,
  getStep: `SELECT * FROM logic_workflow_steps WHERE ${workflowKey} AND step = ?`,
  claim: `
    WITH args(receipt, at, lease, workflow, run_id) AS (VALUES (?, ?, ?, ?, ?))
    UPDATE logic_workflow_runs SET status = 'running', receipt = args.receipt, claimed_at = args.at,
      available_at = args.lease, ${clearWait} FROM args
    WHERE logic_workflow_runs.workflow = args.workflow AND logic_workflow_runs.run_id = args.run_id
      AND status IN ('waiting', 'running') AND available_at <= args.at RETURNING run_id`,
  extend: `
    WITH sampled(at, duration) AS MATERIALIZED (VALUES (${workflowNow}, (CAST(round(? * 1000000) AS INTEGER) + 999) / 1000))
    UPDATE logic_workflow_runs SET available_at = CASE WHEN (SELECT at FROM sampled) - claimed_at < 900000
      THEN (SELECT at + duration FROM sampled) ELSE available_at END
    WHERE ${ownedWorkflow} RETURNING (SELECT at FROM sampled) - claimed_at < 900000 AS extended`,
  countSteps: `SELECT count(*) AS count FROM logic_workflow_steps WHERE ${workflowKey}`,
  insertStep: `
    WITH args(workflow, run_id, step, kind, fn, wait, input_hash, status, attempts, max_attempts,
      result, error, step_id, created_at, finished_at, receipt, reservation_receipt) AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?))
    INSERT INTO logic_workflow_steps (workflow, run_id, step, kind, fn, wait, input_hash, status, attempts, max_attempts,
      result, error, step_id, created_at, finished_at, reservation_receipt)
    SELECT workflow, run_id, step, kind, fn, wait, input_hash, status, attempts, max_attempts,
      result, error, step_id, created_at, finished_at, reservation_receipt FROM args
    WHERE args.receipt IS NULL OR EXISTS (SELECT 1 FROM logic_workflow_runs
      WHERE workflow = args.workflow AND run_id = args.run_id AND status = 'running' AND receipt = args.receipt)
    ON CONFLICT (workflow, run_id, step) DO NOTHING RETURNING step`,
  updateStep: `
    WITH args(status, attempts, result, error, finished_at, workflow, run_id, step, kind, old_status, old_attempts, receipt, reservation_receipt)
    AS (VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?))
    UPDATE logic_workflow_steps SET status = args.status, attempts = args.attempts, result = args.result,
      error = args.error, finished_at = args.finished_at, reservation_receipt = args.reservation_receipt FROM args
    WHERE logic_workflow_steps.workflow = args.workflow AND logic_workflow_steps.run_id = args.run_id
      AND logic_workflow_steps.step = args.step AND logic_workflow_steps.kind = args.kind
      AND logic_workflow_steps.status = args.old_status AND logic_workflow_steps.attempts = args.old_attempts
      AND (args.receipt IS NULL OR EXISTS (SELECT 1 FROM logic_workflow_runs
        WHERE workflow = args.workflow AND run_id = args.run_id AND status = 'running' AND receipt = args.receipt))
    RETURNING step`,
  parkSleep: parkWorkflow,
  parkWait: `WITH timer(name, step, at, timed) AS (VALUES (?, ?, ?, ?))
    UPDATE logic_workflow_runs SET status = 'waiting', waiting_for = timer.name, wait_step = timer.step,
      deadline = timer.at, available_at = timer.at, ${releaseWorkflow}
    FROM timer WHERE ${ownedWorkflow} AND (NOT timer.timed OR timer.at IS NOT NULL) RETURNING run_id`,
  settleWait: `UPDATE logic_workflow_runs SET available_at = ?, ${clearWait}
    WHERE ${workflowKey} AND status = 'waiting' AND wait_step = ? RETURNING run_id`,
  complete: terminalWorkflow(`status = 'done', output = args.value, available_at = NULL, ${releaseWorkflow}`),
  fail: terminalWorkflow(`status = 'failed', error = args.value, output = NULL, available_at = NULL, ${clearWait}, ${releaseWorkflow}`),
  failAt: `UPDATE logic_workflow_runs SET status = 'failed', error = ?, finished_at = ?, output = NULL,
      available_at = NULL, ${clearWait}, ${releaseWorkflow} WHERE ${ownedWorkflow} RETURNING run_id`,
  retry: `UPDATE logic_workflow_runs SET status = 'waiting', error = NULL, finished_at = NULL, available_at = ?
    WHERE ${workflowKey} AND status = 'failed' RETURNING run_id`,
  cancel: `UPDATE logic_workflow_runs SET ${cancelWorkflow}, finished_at = ?
    WHERE ${workflowKey} AND status IN ('waiting', 'running', 'failed') RETURNING run_id`,
  cancelOwnRun: terminalWorkflow(cancelWorkflow, false),
  keep: `
    WITH args(workflow, run_id, wait, value) AS (VALUES (?, ?, ?, ?))
    INSERT INTO logic_workflow_inbox (workflow, run_id, seq, wait, value)
    SELECT args.workflow, args.run_id, coalesce((SELECT max(seq) FROM logic_workflow_inbox
      WHERE workflow = args.workflow AND run_id = args.run_id), 0) + 1, args.wait, args.value FROM args RETURNING seq`,
  oldestInbox: `SELECT seq, value FROM logic_workflow_inbox WHERE ${workflowKey} AND wait = ? ORDER BY seq LIMIT 1`,
  deleteInboxValue: `DELETE FROM logic_workflow_inbox WHERE ${workflowKey} AND seq = ? RETURNING seq`,
  clearInbox: `DELETE FROM logic_workflow_inbox WHERE ${workflowKey} RETURNING seq`,
  lockPrunable: `SELECT workflow, run_id FROM logic_workflow_runs
    WHERE status IN ('done', 'cancelled') AND finished_at < ? ORDER BY workflow, run_id`,
  deleteSteps: `DELETE FROM logic_workflow_steps WHERE ${workflowKey} RETURNING step`,
  prune: `DELETE FROM logic_workflow_runs WHERE ${workflowKey}
    AND status IN ('done', 'cancelled') AND finished_at < ? RETURNING run_id`,
};

const statements: JobsSql = {
  sharedSweep: {
    lockDue: `WITH args(grace, queue, cutoff) AS (VALUES (?, ?, ?))
      SELECT id, available_at AS at, created_at AS created FROM logic_jobs, args
      WHERE status = 'pending' AND available_at <= args.cutoff - cast(args.grace * 1000 as integer) AND ${firstOfKey}
        AND coalesce(nullif(args.queue, ''), coalesce(job ->> 'queue', 'default')) = coalesce(job ->> 'queue', 'default')
      ORDER BY available_at, created_at, rowid LIMIT 1`,
    claimLocked: `WITH args(token, lease, grace, job_id, at) AS (SELECT ?, ?, ?, ?, ${now})
      UPDATE logic_jobs SET attempts = attempts + 1, receipt = args.token, claimed_at = args.at,
        available_at = args.at + cast(args.lease * 1000 as integer)
      FROM args WHERE id = args.job_id AND status = 'pending'
        AND available_at <= args.at - cast(args.grace * 1000 as integer) AND ${firstOfKey}
      RETURNING job, attempts`,
  },
  // a waiting row with this key: a call replaces it (its id, job and time: Oban's `replace`), a unique delivery is
  // dropped. `json_each.key` is the row's place in the list. `WHERE true`: SQLite needs it to tell an upsert's ON
  // CONFLICT from a join's ON
  insert: `
    INSERT INTO logic_jobs (id, job, available_at, unique_key, order_key)
    SELECT value ->> 'id', value -> 'job', coalesce(value ->> 'at', ${inSeconds}), value ->> 'unique', value ->> 'order'
    FROM json_each(?) WHERE true ORDER BY json_each.key
    ON CONFLICT (unique_key) WHERE status = 'pending' and attempts = 0
    DO UPDATE SET id = excluded.id, job = excluded.job, available_at = excluded.available_at, last_error = NULL
    WHERE excluded.job ->> 'kind' = 'call'
    RETURNING id`,
  recordTicks: `INSERT INTO logic_cron_runs (id) SELECT value FROM json_each(?) WHERE true ON CONFLICT DO NOTHING RETURNING id`,
  pruneTicks: `DELETE FROM logic_cron_runs WHERE ran_at < ${now} - 86400000 RETURNING id`,
  claimNew: `
    UPDATE logic_jobs SET attempts = 1, receipt = ?, claimed_at = ${now}, available_at = ${inSeconds}
    WHERE id = ? AND attempts = 0 AND status = 'pending' AND ${firstOfKey} RETURNING id`,
  // no row locks to skip: SQLite has one writer at a time, and this statement is one write
  claimDue: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = ?, claimed_at = ${now}, available_at = ${inSeconds}
    WHERE id = (SELECT id FROM logic_jobs WHERE status = 'pending' AND available_at <= ${now} - cast(? * 1000 as integer) AND ${firstOfKey}
      AND coalesce(nullif(?, ''), coalesce(job ->> 'queue', 'default')) = coalesce(job ->> 'queue', 'default') ORDER BY available_at LIMIT 1)
    RETURNING job, attempts`,
  claimOne: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = ?, claimed_at = ${now}, available_at = ${inSeconds}
    WHERE id = ? AND status = 'pending' AND available_at <= ${now}
    RETURNING job, attempts`,
  // due, or never tried and waiting only for its turn (not for a `delay`): no need to wait for a sweep
  claimNext: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = ?, claimed_at = ${now}, available_at = ${inSeconds}
    WHERE id = (SELECT id FROM logic_jobs WHERE status = 'pending' AND order_key = ? AND (available_at <= ${now} OR (attempts = 0 AND job ->> 'runAt' IS NULL))
      AND ${firstOfKey} ORDER BY rowid LIMIT 1)
    RETURNING job, attempts`,
  extend: `UPDATE logic_jobs SET available_at = ${inSeconds} WHERE ${mine} RETURNING id`,
  backOff: `UPDATE logic_jobs SET available_at = ${inSeconds}, last_error = ?, claimed_at = NULL WHERE ${mine} RETURNING id`,
  markFailed: `UPDATE logic_jobs SET status = 'failed', last_error = ?, failed_at = ${now}, claimed_at = NULL WHERE ${mine} RETURNING id`,
  remove: `DELETE FROM logic_jobs WHERE ${mine} RETURNING id`,
  retry: `
    UPDATE logic_jobs SET status = 'pending', attempts = 0, receipt = NULL, claimed_at = NULL, available_at = ${now}, last_error = NULL, failed_at = NULL, unique_key = NULL
    WHERE id = ? AND status = 'failed' RETURNING id`,
  fail: `
    INSERT INTO logic_jobs (id, job, status, last_error, failed_at) VALUES (?, ?, 'failed', ?, ${now})
    ON CONFLICT (id) DO UPDATE SET status = 'failed', last_error = excluded.last_error, failed_at = excluded.failed_at
    RETURNING id`,
  // each field by its type and value: a missing one isn't null, and true isn't 1
  failed: `
    WITH p(source, want, at, after_id) AS (SELECT NULLIF(?, ''), NULLIF(?, ''), CAST(NULLIF(?, '') AS INTEGER), NULLIF(?, ''))
    SELECT j.id, j.job, j.last_error, j.failed_at FROM logic_jobs j, p
    WHERE j.status = 'failed'
      AND (p.source IS NULL OR coalesce(j.job ->> '$.listener', j.job ->> '$.cron', j.job ->> '$.fn') = p.source)
      AND (p.want IS NULL OR NOT EXISTS (
        SELECT 1 FROM json_each(p.want) AS w
        WHERE json_type(coalesce(j.job -> '$.scope', j.job -> '$.envelope.scope'), w.value ->> '$.jsonPath') IS NOT json_type(w.value, '$.value')
           OR json_extract(coalesce(j.job -> '$.scope', j.job -> '$.envelope.scope'), w.value ->> '$.jsonPath') IS NOT json_extract(w.value, '$.value')))
      AND (p.at IS NULL OR (j.failed_at, j.id) < (p.at, p.after_id))
    ORDER BY j.failed_at DESC, j.id DESC
    LIMIT ?`,
  forget: `DELETE FROM logic_jobs WHERE id = ? AND status = 'failed' RETURNING id`,
  take: `DELETE FROM logic_jobs WHERE id = ? AND status = 'failed' RETURNING job`,
};

/** Your database as the queue: see `databaseQueue` in `logic-sdk/postgres`, which this matches. */
export const databaseQueue = (options: DatabaseQueueOptions = {}): StoredJobs => storedJobs(statements, workflowStatements, options);

/** A table in front of another queue: see `outbox` in `logic-sdk/postgres`, which this matches. */
export const outbox = (queue: JobsAdapter, options: OutboxOptions = {}): StoredJobs => storedJobs(statements, workflowStatements, options, queue);

/**
 * Failed jobs in your jobs table, for a queue that can't keep them itself: `jobs: { adapter: cloudflareQueue(env.JOBS),
 * failed: failedJobs() }`. Like Laravel's `failed` driver. `databaseQueue` and `outbox` keep their own.
 */
export const failedJobs = (): FailedJobs => failedStore(statements);
