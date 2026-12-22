import type { StoredJob, WorkflowJob } from "./types.ts";

/**
 * Dialect statements run through the registry's SQL handle. Journal JSON crosses the driver as text:
 * SQL NULL is absence and the text "null" is JSON null. Time comparisons stay at database precision.
 */
export interface WorkflowsSql {
  /** (cutoff): due runs in database order for the test clock, with exact at and the next whole millisecond. */
  drainDue: string;
  /** (workflow, runId, rawInput, scope, depth, now): return run_id only on insertion. */
  insertRun: string;
  /** (workflow, runId): public view columns, with JSON returned as encoded text. */
  getRun: string;
  /** (workflow, runId): lock the run and return its execution columns. */
  lockRun: string;
  /** (workflow, runId, receipt): lock only if running under this receipt. */
  lockOwnedRun: string;
  /** (cutoff): lock a candidate and return its identity and lossless available_at. */
  lockDueRun: string;
  /** (jobAvailableAt, runAvailableAt, jobCreatedAt, runCreatedAt): compare at stored database precision. */
  compareDue: string;
  /** (clockOverride): return a lossless timestamp sampled after locking. */
  clock: string;
  /** (now, availableAt, deadline): eligibility facts at database precision. */
  clockFacts: string;
  /** (now, milliseconds): derive a deadline or lease from that sample, returning null on overflow. */
  addDelay: string;
  /** (now, epochMilliseconds): an absolute sleep is due now if its requested time has passed. */
  sleepAt: string;
  /** (workflow, runId, receipt): owned input, scope, depth and creation time. */
  loadReplay: string;
  /** (workflow, runId): journal for replay. */
  listSteps: string;
  /** (workflow, runId): the unresolved step, if any, read under the run lock. */
  inFlight: string;
  /** (workflow, runId, step): current journal entry under the run lock. */
  getStep: string;
  /** (receipt, now, leaseExpiry, workflow, runId): claim a selected and locked eligible run. */
  claim: string;
  /** (clockOverride, lease, workflow, runId, receipt): return whether the owned lease extended. */
  extend: string;
  /** Count entries under a run lock before admitting a new one. */
  countSteps: string;
  /** Insert if absent, with the current run fence. */
  insertStep: string;
  /** Guard on original kind, identity, status and attempts, including selective operator resets. Return the affected key. */
  updateStep: string;
  /** (availableAt, workflow, runId, receipt): publish a sleep and release ownership. */
  parkSleep: string;
  /** (wait, step, deadline, timed, workflow, runId, receipt): publish the open wait and release ownership. */
  parkWait: string;
  /** (availableAt, workflow, runId, waitStep): clear the answered wait and make its run due. */
  settleWait: string;
  /** (workflow, runId, receipt, output, clockOverride): finish the owned run and return run_id. */
  complete: string;
  /** (workflow, runId, receipt, failure, clockOverride): fail the owned run and return run_id. */
  fail: string;
  /** (failure, now, workflow, runId, receipt): fail after recording an outcome with the same clock sample. */
  failAt: string;
  /** (now, workflow, runId): reopen the failed run after any selected reset. */
  retry: string;
  /** (now, workflow, runId): cancel a locked waiting, running or failed run. */
  cancel: string;
  /** (workflow, runId, wait, value): append at the next seq under the run lock. */
  keep: string;
  /** (workflow, runId, wait): find the lowest matching seq under the run lock. */
  oldestInbox: string;
  /** (workflow, runId, seq): delete exactly the selected inbox entry. */
  deleteInboxValue: string;
  /** (workflow, runId): delete all outstanding values in the cancellation or prune transaction. */
  clearInbox: string;
  /** (before): lock only eligible terminal runs. */
  lockPrunable: string;
  /** (workflow, runId): delete journal entries in the prune transaction. */
  deleteSteps: string;
  /** (workflow, runId, before): delete the locked terminal run after its dependents. */
  prune: string;
}

export interface WorkflowCapability {
  readonly statements: WorkflowsSql;
  /** Milliseconds before a run's lease expires. */
  readonly lease: number;
  /** Milliseconds to wait after a failed step attempt. */
  readonly backoff: (attempt: number) => number;
}

/** The ordinary-job statements a registry uses for a shared slot. Each runs on the selection transaction. */
export interface JobSweepSql {
  /** `(grace, queue, cutoff)`: lock the oldest eligible job and return its id and lossless available and creation times. `''` means any queue. */
  lockDue: string;
  /** `(receipt, lease, grace, id)`: recheck the selected job and claim it, returning job JSON and attempts. */
  claimLocked: string;
}

export interface WorkflowClaim {
  workflow: string;
  runId: string;
  receipt: string;
}

export type SweepClaim =
  | { kind: "job"; job: StoredJob; receipt: string; attempt: number }
  | { kind: "workflow"; claim: WorkflowClaim };

export interface WorkflowSweep {
  /**
   * Apply queue priority, compare the oldest eligible job and run at database precision, and commit just the
   * winning claim. Use a deterministic tie-breaker and reselect on a lost candidate race. Null means no eligible
   * item remains for this slot.
   */
  claimNext(
    jobs: { statements: JobSweepSql; lease: number; grace: number },
    queues?: readonly string[],
  ): Promise<SweepClaim | null>;
  /** Execute an already committed workflow claim and account for its outcome in this slot. */
  run(claim: WorkflowClaim): Promise<"done" | "failed" | "retrying">;
}

export const workflowWake = (workflow: string, runId: string): WorkflowJob => ({
  kind: "workflow",
  id: crypto.randomUUID(),
  workflow,
  runId,
  queue: "default",
  attempts: 1,
});

export type StepKind = "fn" | "sleep" | "wait";
export type StepStatus = "open" | "in_flight" | "retry" | "done" | "error";
