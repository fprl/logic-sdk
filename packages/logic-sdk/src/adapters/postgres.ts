import { causes } from "../core/errors.ts";
import type { FailedJobs, JobsAdapter } from "../core/types.ts";
// The jobs table on Postgres, in SQL. With Drizzle, import from `logic-sdk/drizzle/pg` instead: the same two
// functions, plus the table for your schema.
import type { WorkflowsSql } from "../core/workflows.ts";
import {
  failedStore,
  storedJobs,
  type DatabaseQueueOptions,
  type JobsSql,
  type OutboxOptions,
  type StoredJobs,
} from "./stored-jobs.ts";

/** The tables behind `databaseQueue` and `outbox`, for your migrations. Drizzle users re-export `jobsTable` instead. */
export const jobsSchema = `
CREATE TABLE IF NOT EXISTS logic_jobs (
  id text PRIMARY KEY,
  job jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  receipt text,
  claimed_at timestamptz,
  last_error text,
  failed_at timestamptz,
  unique_key text,
  order_key text,
  seq bigserial NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS logic_jobs_due ON logic_jobs (available_at) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS logic_jobs_unique ON logic_jobs (unique_key) WHERE status = 'pending' and attempts = 0;
CREATE INDEX IF NOT EXISTS logic_jobs_order ON logic_jobs (order_key, seq) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS logic_jobs_order_started ON logic_jobs (order_key) WHERE status = 'pending' AND attempts > 0;
CREATE INDEX IF NOT EXISTS logic_jobs_failed ON logic_jobs (failed_at, id) WHERE status = 'failed';
CREATE TABLE IF NOT EXISTS logic_cron_runs (
  id text PRIMARY KEY,
  ran_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS logic_cron_runs_ran_at ON logic_cron_runs (ran_at);
`;

// `$n::text::jsonb`, not `$n::jsonb`: a driver that sees a jsonb parameter encodes our JSON string a second time.
const mine = (n: number) => `id = $${n} AND receipt = $${n + 1} AND status = 'pending'`;
const interval = (n: number) => `($${n}::float8 * interval '1 millisecond')`;
/**
 * A row may run when it has started already (one per key: a retry backing off), or when no other open row of its key
 * started or came before it (`seq`, the insert order). A failed row put back by `retry(id)` waits behind one that started.
 * The unique index keeps one started row per key when claims overlap.
 */
const firstOfKey = `(order_key IS NULL OR attempts > 0 OR NOT EXISTS (
  SELECT 1 FROM logic_jobs o WHERE o.order_key = logic_jobs.order_key AND o.status = 'pending' AND o.id <> logic_jobs.id AND (o.seq < logic_jobs.seq OR o.attempts > 0)))`;

export const workflowsSchema = `
CREATE TABLE IF NOT EXISTS logic_workflow_runs (
  workflow text NOT NULL,
  run_id text NOT NULL,
  status text NOT NULL,
  input jsonb,
  output jsonb,
  error jsonb,
  scope jsonb NOT NULL,
  depth integer NOT NULL,
  waiting_for text,
  wait_step text,
  deadline timestamptz,
  available_at timestamptz,
  receipt text,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL,
  finished_at timestamptz,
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
  result jsonb,
  error jsonb,
  step_id text,
  reservation_receipt text,
  created_at timestamptz NOT NULL,
  finished_at timestamptz,
  PRIMARY KEY (workflow, run_id, step)
);
CREATE TABLE IF NOT EXISTS logic_workflow_inbox (
  workflow text NOT NULL,
  run_id text NOT NULL,
  seq integer NOT NULL,
  wait text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (workflow, run_id, seq)
);
`;

const workflowKey = (n: number) => `workflow = $${n} AND run_id = $${n + 1}`;
const ownedWorkflow = (n: number) => `${workflowKey(n)} AND status = 'running' AND receipt = $${n + 2}`;
const workflowNow = (n: number) => `coalesce(to_timestamp($${n}::float8 / 1000), clock_timestamp())`;
const utc = (expression: string) => `to_char((${expression}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const runColumns = `workflow, run_id, status, input::text, output::text, error::text, scope::text, depth,
  waiting_for, wait_step, ${utc("deadline")} AS deadline, ${utc("available_at")} AS available_at, receipt,
  ${utc("created_at")} AS created_at, ${utc("finished_at")} AS finished_at`;

const stepColumns = `step, kind, fn, wait, input_hash, status, attempts, max_attempts, result::text, error::text, step_id, reservation_receipt`;
const clearWait = "waiting_for = NULL, wait_step = NULL, deadline = NULL";
const releaseWorkflow = "receipt = NULL, claimed_at = NULL";
const parkWorkflow = `UPDATE logic_workflow_runs SET status = 'waiting', available_at = $1::timestamptz, ${releaseWorkflow} WHERE ${ownedWorkflow(2)} AND $1::timestamptz IS NOT NULL RETURNING run_id`;
const cancelWorkflow = `status = 'cancelled', output = NULL, error = NULL, available_at = NULL, ${clearWait}`;

// Terminal transitions hold the run lock before passing a clock override.
const terminalWorkflow = (changes: string) => `
  UPDATE logic_workflow_runs SET ${changes}, finished_at = ${workflowNow(5)}
  WHERE ${ownedWorkflow(1)} RETURNING run_id`;

const workflowStatements: WorkflowsSql = {
  drainDue: `SELECT workflow, run_id, ${utc("available_at")} AS at, ceil(extract(epoch FROM available_at) * 1000)::float8 AS ms
    FROM logic_workflow_runs WHERE status IN ('waiting', 'running') AND available_at <= to_timestamp($1::float8 / 1000)
    ORDER BY logic_workflow_runs.available_at, workflow, run_id`,
  insertRun: `
    INSERT INTO logic_workflow_runs (workflow, run_id, input, scope, depth, status, available_at, created_at)
    SELECT $1, $2, $3::text::jsonb, $4::text::jsonb, $5, 'waiting', sampled.at, sampled.at
    FROM (SELECT ${workflowNow(6)} AS at) AS sampled
    ON CONFLICT (workflow, run_id) DO NOTHING RETURNING run_id`,
  getRun: `SELECT ${runColumns} FROM logic_workflow_runs WHERE ${workflowKey(1)}`,
  lockRun: `SELECT ${runColumns} FROM logic_workflow_runs WHERE ${workflowKey(1)} FOR UPDATE`,
  lockOwnedRun: `SELECT 1 FROM logic_workflow_runs WHERE ${ownedWorkflow(1)} FOR UPDATE`,
  lockDueRun: `SELECT ${runColumns} FROM logic_workflow_runs
    WHERE status IN ('waiting', 'running') AND available_at <= $1::timestamptz
    ORDER BY logic_workflow_runs.available_at, logic_workflow_runs.created_at, workflow, run_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
  compareDue: `SELECT CASE WHEN ($1::timestamptz, $3::timestamptz) < ($2::timestamptz, $4::timestamptz) THEN -1
    WHEN ($1::timestamptz, $3::timestamptz) > ($2::timestamptz, $4::timestamptz) THEN 1 ELSE 0 END AS ordering`,
  clock: `SELECT ${utc(workflowNow(1))} AS now`,
  clockFacts: `SELECT $2::timestamptz <= $1::timestamptz AS due, $1::timestamptz < $3::timestamptz AS before_deadline`,
  // Keep the sampled microseconds and split large intervals to stay within the native range.
  addDelay: `
    SELECT ${utc(`CASE WHEN extract(epoch FROM $1::timestamptz) * 1000 + $2::numeric <= 8640000000000000
      THEN (($1::timestamptz AT TIME ZONE 'UTC') + make_interval(days => div($2::numeric, 86400000)::integer)
        + mod($2::numeric, 86400000)::float8 * interval '1 millisecond') AT TIME ZONE 'UTC' END`)} AS at`,
  sleepAt: `SELECT ${utc(`CASE WHEN $2::numeric > extract(epoch FROM $1::timestamptz) * 1000
    THEN to_timestamp($2::float8 / 1000) ELSE $1::timestamptz END`)} AS at`,
  loadReplay: `SELECT input::text, scope::text, depth, ${utc("created_at")} AS created_at FROM logic_workflow_runs WHERE ${ownedWorkflow(1)} FOR UPDATE`,
  listSteps: `SELECT ${stepColumns} FROM logic_workflow_steps WHERE ${workflowKey(1)}`,
  inFlight: `SELECT step FROM logic_workflow_steps WHERE ${workflowKey(1)} AND status = 'in_flight'`,
  getStep: `SELECT ${stepColumns} FROM logic_workflow_steps WHERE ${workflowKey(1)} AND step = $3`,
  claim: `UPDATE logic_workflow_runs SET status = 'running', receipt = $1, claimed_at = $2::timestamptz,
      available_at = $3::timestamptz, ${clearWait}
    WHERE ${workflowKey(4)} AND status IN ('waiting', 'running') AND available_at <= $2::timestamptz RETURNING run_id`,
  extend: `
    WITH owned AS MATERIALIZED (SELECT claimed_at FROM logic_workflow_runs WHERE ${ownedWorkflow(3)} FOR UPDATE),
    sampled AS MATERIALIZED (SELECT ${workflowNow(1)} AS at, claimed_at AS started FROM owned)
    UPDATE logic_workflow_runs SET available_at = CASE WHEN sampled.at - sampled.started < interval '15 minutes'
      THEN sampled.at + ${interval(2)} ELSE available_at END
    FROM sampled WHERE ${ownedWorkflow(3)}
    RETURNING sampled.at - sampled.started < interval '15 minutes' AS extended`,
  countSteps: `SELECT count(*) AS count FROM logic_workflow_steps WHERE ${workflowKey(1)}`,
  insertStep: `
    INSERT INTO logic_workflow_steps (workflow, run_id, step, kind, fn, wait, input_hash, status, attempts, max_attempts,
      result, error, step_id, created_at, finished_at, reservation_receipt)
    SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::text::jsonb, $12::text::jsonb, $13, $14::timestamptz, $15::timestamptz, $17::text
    WHERE $16::text IS NULL OR EXISTS (SELECT 1 FROM logic_workflow_runs
      WHERE ${workflowKey(1)} AND status IN ('running', 'cancelled') AND receipt = $16)
    ON CONFLICT (workflow, run_id, step) DO NOTHING RETURNING step`,
  updateStep: `
    UPDATE logic_workflow_steps SET status = $1, attempts = $2, result = $3::text::jsonb, error = $4::text::jsonb,
      finished_at = $5::timestamptz, reservation_receipt = $13::text
    WHERE ${workflowKey(6)} AND step = $8 AND kind = $9 AND status = $10 AND attempts = $11
      AND ($12::text IS NULL OR EXISTS (SELECT 1 FROM logic_workflow_runs
        WHERE ${workflowKey(6)} AND status IN ('running', 'cancelled') AND receipt = $12)) RETURNING step`,
  parkSleep: parkWorkflow,
  parkWait: `UPDATE logic_workflow_runs SET status = 'waiting', waiting_for = $1, wait_step = $2, deadline = $3::timestamptz,
      available_at = $3::timestamptz, ${releaseWorkflow}
    WHERE ${ownedWorkflow(5)} AND (NOT $4::boolean OR $3::timestamptz IS NOT NULL) RETURNING run_id`,
  settleWait: `UPDATE logic_workflow_runs SET available_at = $1::timestamptz, ${clearWait}
    WHERE ${workflowKey(2)} AND status = 'waiting' AND wait_step = $4 RETURNING run_id`,
  complete: terminalWorkflow(`status = 'done', output = $4::text::jsonb, available_at = NULL, ${releaseWorkflow}`),
  fail: terminalWorkflow(
    `status = 'failed', error = $4::text::jsonb, output = NULL, available_at = NULL, ${clearWait}, ${releaseWorkflow}`,
  ),
  failAt: `UPDATE logic_workflow_runs SET status = 'failed', error = $1::text::jsonb, finished_at = $2::timestamptz,
      output = NULL, available_at = NULL, ${clearWait}, ${releaseWorkflow}
    WHERE ${ownedWorkflow(3)} RETURNING run_id`,
  retry: `UPDATE logic_workflow_runs SET status = 'waiting', error = NULL, finished_at = NULL, available_at = $1::timestamptz
    WHERE ${workflowKey(2)} AND status = 'failed' RETURNING run_id`,
  cancel: `UPDATE logic_workflow_runs SET ${cancelWorkflow}, ${releaseWorkflow}, finished_at = $1::timestamptz
    WHERE ${workflowKey(2)} AND status IN ('waiting', 'running', 'failed') RETURNING run_id`,
  keep: `
    INSERT INTO logic_workflow_inbox (workflow, run_id, seq, wait, value)
    SELECT $1, $2, coalesce(max(seq), 0) + 1, $3, $4::text::jsonb FROM logic_workflow_inbox WHERE ${workflowKey(1)}
    RETURNING seq`,
  oldestInbox: `SELECT seq, value::text FROM logic_workflow_inbox WHERE ${workflowKey(1)} AND wait = $3 ORDER BY seq LIMIT 1`,
  deleteInboxValue: `DELETE FROM logic_workflow_inbox WHERE ${workflowKey(1)} AND seq = $3 RETURNING seq`,
  clearInbox: `DELETE FROM logic_workflow_inbox WHERE ${workflowKey(1)} RETURNING seq`,
  lockPrunable: `SELECT workflow, run_id FROM logic_workflow_runs
    WHERE status IN ('done', 'cancelled') AND extract(epoch FROM finished_at) * 1000 < $1::numeric
    ORDER BY workflow, run_id FOR UPDATE`,
  deleteSteps: `DELETE FROM logic_workflow_steps WHERE ${workflowKey(1)} RETURNING step`,
  prune: `DELETE FROM logic_workflow_runs WHERE ${workflowKey(1)}
    AND status IN ('done', 'cancelled') AND extract(epoch FROM finished_at) * 1000 < $3::numeric RETURNING run_id`,
};

const statements: JobsSql = {
  lostTurn(error) {
    for (const e of causes(error)) {
      if (
        "code" in e &&
        e.code === "23505" &&
        (("constraint" in e && e.constraint === "logic_jobs_order_started") ||
          ("constraint_name" in e && e.constraint_name === "logic_jobs_order_started"))
      ) {
        return true;
      }
    }

    return false;
  },
  sharedSweep: {
    lockDue: `SELECT id, ${utc("available_at")} AS at, ${utc("created_at")} AS created FROM logic_jobs
      WHERE status = 'pending' AND available_at <= $3::timestamptz - ${interval(1)} AND ${firstOfKey}
        AND coalesce(nullif($2::text, ''), coalesce(job ->> 'queue', 'default')) = coalesce(job ->> 'queue', 'default')
      ORDER BY logic_jobs.available_at, logic_jobs.created_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED`,
    claimLocked: `WITH sampled AS MATERIALIZED (SELECT clock_timestamp() AS at)
      UPDATE logic_jobs SET attempts = attempts + 1, receipt = $1, claimed_at = sampled.at,
        available_at = sampled.at + ${interval(2)}
      FROM sampled WHERE id = $4 AND status = 'pending'
        AND available_at <= sampled.at - ${interval(3)} AND ${firstOfKey}
      RETURNING job::text AS job, attempts`,
  },
  // a waiting row with this key: a call replaces it (its id, job and time: Oban's `replace`), a unique delivery is
  // dropped. Postgres locks the row either way, so it can't start before this transaction ends and miss its change
  insert: `
    INSERT INTO logic_jobs (id, job, available_at, unique_key, order_key)
    SELECT r->>'id', r->'job', coalesce(to_timestamp((r->>'at')::float8 / 1000), now() + (r->>'pickup')::float8 * interval '1 millisecond'), r->>'unique', r->>'order'
    FROM jsonb_array_elements($1::text::jsonb) WITH ORDINALITY AS rows(r, n) ORDER BY n
    ON CONFLICT (unique_key) WHERE status = 'pending' and attempts = 0
    DO UPDATE SET id = excluded.id, job = excluded.job, available_at = excluded.available_at, last_error = NULL
    WHERE excluded.job->>'kind' = 'call'`,
  recordTicks: `INSERT INTO logic_cron_runs (id) SELECT jsonb_array_elements_text($1::text::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
  pruneTicks: `DELETE FROM logic_cron_runs WHERE ran_at < now() - interval '1 day'`,
  claimNew: `
    UPDATE logic_jobs SET attempts = 1, receipt = $1, claimed_at = now(), available_at = now() + ${interval(2)}
    WHERE id = $3 AND attempts = 0 AND status = 'pending' AND ${firstOfKey} RETURNING id`,
  // `=`, not `IN`: Postgres may run an IN subquery once per row, and lock a new row each time
  claimDue: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = $1, claimed_at = now(), available_at = now() + ${interval(2)}
    WHERE id = (SELECT id FROM logic_jobs WHERE status = 'pending' AND available_at <= now() - ${interval(3)} AND ${firstOfKey}
      AND coalesce(nullif($4::text, ''), coalesce(job ->> 'queue', 'default')) = coalesce(job ->> 'queue', 'default') ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING job::text AS job, attempts`,
  // the row a queue's signal names, if it's due. It waits for a transaction holding the row (a replace) rather than
  // skip it: there's no other row to take
  claimOne: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = $1, claimed_at = now(), available_at = now() + ${interval(2)}
    WHERE id = $3 AND status = 'pending' AND available_at <= now()
    RETURNING job::text AS job, attempts`,
  // due, or never tried and waiting only for its turn (not for a `delay`): no need to wait for a sweep
  claimNext: `
    UPDATE logic_jobs SET attempts = attempts + 1, receipt = $1, claimed_at = now(), available_at = now() + ${interval(2)}
    WHERE id = (SELECT id FROM logic_jobs WHERE status = 'pending' AND order_key = $3 AND (available_at <= now() OR (attempts = 0 AND job->>'runAt' IS NULL))
      AND ${firstOfKey} ORDER BY seq LIMIT 1 FOR UPDATE SKIP LOCKED)
    RETURNING job::text AS job, attempts`,
  extend: `UPDATE logic_jobs SET available_at = now() + ${interval(1)} WHERE ${mine(2)}`,
  backOff: `UPDATE logic_jobs SET available_at = now() + ${interval(1)}, last_error = $2, claimed_at = NULL WHERE ${mine(3)}`,
  markFailed: `UPDATE logic_jobs SET status = 'failed', last_error = $1, failed_at = now(), claimed_at = NULL WHERE ${mine(2)}`,
  remove: `DELETE FROM logic_jobs WHERE ${mine(1)}`,
  // its receipt goes, so the runner that lost it can't finish the new run. Its key goes: it has run, so it's no longer
  // a call a newer one replaces (and one may be waiting with it)
  retry: `
    UPDATE logic_jobs SET status = 'pending', attempts = 0, receipt = NULL, claimed_at = NULL, available_at = now(), last_error = NULL, failed_at = NULL, unique_key = NULL
    WHERE id = $1 AND status = 'failed' RETURNING id`,
  fail: `
    INSERT INTO logic_jobs (id, job, status, last_error, failed_at) VALUES ($1, $2::text::jsonb, 'failed', $3, now())
    ON CONFLICT (id) DO UPDATE SET status = 'failed', last_error = excluded.last_error, failed_at = excluded.failed_at`,
  // field by field, as SQLite matches, so both databases agree; `failed_at` back as text to the microsecond, for the cursor
  failed: `
    WITH p AS (SELECT NULLIF($1, '') AS source, NULLIF($2, '') AS want, NULLIF($3, '')::timestamptz AS at, NULLIF($4, '') AS after_id)
    SELECT j.id, j.job::text AS job, j.last_error, to_char(j.failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS failed_at
    FROM logic_jobs j, p
    WHERE j.status = 'failed'
      AND (p.source IS NULL OR coalesce(j.job ->> 'listener', j.job ->> 'cron', j.job ->> 'fn') = p.source)
      AND (p.want IS NULL OR NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p.want::jsonb) AS w(m)
        WHERE (coalesce(j.job -> 'scope', j.job #> '{envelope,scope}') #> ARRAY(SELECT jsonb_array_elements_text(w.m -> 'path'))) IS DISTINCT FROM (w.m -> 'value')))
      AND (p.at IS NULL OR (j.failed_at, j.id) < (p.at, p.after_id))
    ORDER BY j.failed_at DESC, j.id DESC
    LIMIT $5::int`,
  forget: `DELETE FROM logic_jobs WHERE id = $1 AND status = 'failed' RETURNING id`,
  take: `DELETE FROM logic_jobs WHERE id = $1 AND status = 'failed' RETURNING job::text AS job`,
};

/**
 * Your database as the queue, like Laravel's `database` driver: jobs are rows written through the caller's db, so
 * a committed one is never lost. At delivery the request runs them (through `waitUntil` on serverless), so no worker
 * is needed, or `work(registry)` in the same process takes the jobs in its queues; `sweep` picks up what a crash, a retry
 * or a delay left behind. With `runIn: "worker"`, requests only write rows and workers run them. At least once: a crash
 * between a job finishing and its row being deleted runs it again.
 *
 * ```ts
 * const registry = createRegistry({ modules, database, jobs: { adapter: databaseQueue(), scope: { store, load } } });
 * work(registry); // from logic-sdk/node, or registry.jobs.sweep() from a platform's cron trigger
 * ```
 */
export const databaseQueue = (options: DatabaseQueueOptions = {}): StoredJobs =>
  storedJobs(statements, workflowStatements, options);

/**
 * The outbox pattern: a table in front of another queue. Jobs are rows written through the caller's db, and stay
 * rows until they're done: the queue gets a signal per job (per key, for a listener's `key`), and the consumer that gets
 * one runs the row from the table and records how it went there. So tries, failed rows and a key's order are the
 * table's, as with `databaseQueue`. A failed try gets a new signal for when its backoff ends; what no signal covers, the
 * sweep runs 30 seconds past due. At least once: a consumer that dies after the work leaves the row to run again.
 *
 * ```ts
 * jobs: { adapter: outbox(cloudflareQueue(env.JOBS)), scope: { store, load } }
 * ```
 */
export const outbox = (queue: JobsAdapter, options: OutboxOptions = {}): StoredJobs =>
  storedJobs(statements, workflowStatements, options, queue);

/**
 * Failed jobs in your jobs table, for a queue that can't keep them itself: `jobs: { adapter: cloudflareQueue(env.JOBS),
 * failed: failedJobs() }`. Like Laravel's `failed` driver. `databaseQueue` and `outbox` keep their own.
 */
export const failedJobs = (): FailedJobs => failedStore(statements);
