import type { StoredJob, WorkflowRunStatus } from "./types.ts";

export function workflowsNotImplemented(): never {
  throw new Error("[logic-sdk] workflows: not implemented");
}

/**
 * Dialect statements run through the registry's SQL handle. Journal JSON crosses the driver as text:
 * SQL NULL is absence and the text "null" is JSON null. Time comparisons stay at database precision.
 */
export interface WorkflowsSql {
  /** (clockOverride): a row exists when a workflow is due. */
  hasDue: string;
  /** (workflow, runId, rawInput, scope, depth, now): return run_id only on insertion. */
  insertRun: string;
  /** (workflow, runId): public view columns, with JSON returned as encoded text. */
  getRun: string;
  /** (workflow, runId): lock the run and return its execution columns. */
  lockRun: string;
  /** (workflow, runId, receipt): the same read fenced by running status and receipt. */
  lockOwnedRun: string;
  /** (clockOverride): lock a candidate and return its identity and lossless available_at. */
  lockDueRun: string;
  /** (jobAvailableAt, runAvailableAt): compare at stored database precision. */
  compareDue: string;
  /** (clockOverride): return a lossless timestamp sampled after locking. */
  clock: string;
  /** (now, availableAt, deadline, claimedAt, finishedAt, cutoff): exact database comparisons using that sample. */
  clockFacts: string;
  /** (workflow, runId, receipt): owned input, scope, depth and creation time. */
  loadReplay: string;
  /** (workflow, runId): journal for replay. */
  listSteps: string;
  /** (workflow, runId, step): current journal entry for reconciliation. */
  getStep: string;
  /** (workflow, runId, receipt, now, lease): claim the selected eligible run. */
  claim: string;
  /** (workflow, runId, receipt, nextExpiry): extend the owned lease and return run_id. */
  extend: string;
  /** Require absence. Return the affected key. */
  insertStep: string;
  /** Guard on original kind, identity, status and attempts. Return the affected key. */
  updateStep: string;
  /** Guard the selected terminal error and refresh it to retry. */
  resetError: string;
  /** Guard the selected in-flight action and reset only its spent count. */
  resetUnresolved: string;
  /** (workflow, runId, receipt, availableAt): publish a sleep and release ownership. */
  parkSleep: string;
  /** (workflow, runId, receipt, wait, step, deadline): publish the open wait and release ownership. */
  parkWait: string;
  /** (workflow, runId, waitStep, availableAt): clear the answered wait and make its run due. */
  settleWait: string;
  /** (workflow, runId, receipt, output, now): finish the owned run and return run_id. */
  complete: string;
  /** (workflow, runId, receipt, failure, now): fail the owned run and return run_id. */
  fail: string;
  /** (workflow, runId, receipt, availableAt): release the owned run into retry backoff. */
  backoff: string;
  /** (workflow, runId, now): reopen the failed run after any selected reset. */
  retry: string;
  /** (workflow, runId, receiptOrNull, now): cancel under the applicable external or self-cancel fence. */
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

/** Placeholders for statements the phase 2 store stub cannot execute. */
export const workflowStatementStubs: Omit<WorkflowsSql, "hasDue"> = {
  insertRun: "",
  getRun: "",
  lockRun: "",
  lockOwnedRun: "",
  lockDueRun: "",
  compareDue: "",
  clock: "",
  clockFacts: "",
  loadReplay: "",
  listSteps: "",
  getStep: "",
  claim: "",
  extend: "",
  insertStep: "",
  updateStep: "",
  resetError: "",
  resetUnresolved: "",
  parkSleep: "",
  parkWait: "",
  settleWait: "",
  complete: "",
  fail: "",
  backoff: "",
  retry: "",
  cancel: "",
  keep: "",
  oldestInbox: "",
  deleteInboxValue: "",
  clearInbox: "",
  lockPrunable: "",
  deleteSteps: "",
  prune: "",
};

export interface WorkflowCapability {
  readonly statements: WorkflowsSql;
  readonly lease: number;
  readonly backoff: (attempt: number) => number;
}

/** The ordinary-job statements a registry uses for a shared slot. Each runs on the selection transaction. */
export interface JobSweepSql {
  /** `(grace, queue)`: lock the oldest eligible job and return its id and lossless available_at. `''` means any queue. */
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
  run(claim: WorkflowClaim): Promise<"done" | "failed">;
}

/* oxlint-disable unicorn/no-thenable -- Lifecycle branches store a decision in then. */
type Branch<F, D> = { when: (facts: F) => boolean; then: D };
type Cell<F, D> = readonly [...Branch<F, D>[], { otherwise: D }];
type Table<F, D extends { [K in keyof F]: unknown }> = { [K in keyof F]: Cell<F[K], D[K]> };

type RunSource = WorkflowRunStatus | "missing";
type Ownership = { owned: boolean };
type Settlement = { ownership: "owned" | "lost" | "selfCancelled"; misuse: boolean; unresolvedAction: boolean };
type RunFacts = {
  claim: { scheduled: boolean; due: boolean; wait: "none" | "expired" | "open" };
  parkSleep: Settlement & { eligible: boolean };
  parkWait: Settlement & { eligible: boolean; matchingInbox: boolean };
  complete: Settlement & { outstanding: boolean; validOutput: boolean };
  fail: Ownership;
  retry: { reset: "keep" | "terminalError" | "unresolvedAction" | "invalid" };
  cancel: { caller: "external" | "owningStep" | "staleStep" | "alreadyCancelled" };
  resume: { matchesWait: boolean; timed: boolean; beforeDeadline: boolean };
  start: { equalInput: boolean };
  extend: Ownership & { withinRenewalCap: boolean };
  reserveAction: Ownership & { eligible: boolean };
  recordStep: Ownership & { eligible: boolean };
  backoff: Settlement & { eligible: boolean };
  prune: { finishedBeforeCutoff: boolean };
};
type SettlementDecision = "lost" | "selfCancelled" | "failMisuse" | "failUnknownOutcome";
type RunDecision = {
  claim: false | "claim" | "expireAndClaim" | "invalid";
  parkSleep: SettlementDecision | "parkSleep" | "rejected";
  parkWait: SettlementDecision | "parkWait" | "consume" | "rejected";
  complete: SettlementDecision | "complete" | "failOutput";
  fail: "lost" | "fail";
  retry: false | "retry" | "resetErrorAndRetry" | "resetUnresolvedAndRetry" | "invalid";
  cancel: false | "lost" | "cancel" | "selfCancel";
  resume: "resume" | "keep" | "finished" | "missing";
  start: "insert" | "existing" | "differentInput";
  extend: false | "lost" | "extend";
  reserveAction: "lost" | "rejected" | "reserveAction";
  recordStep: "lost" | "rejected" | "recordStep";
  backoff: SettlementDecision | "backoff" | "rejected";
  prune: 0 | "prune";
};
type RunCells = Table<RunFacts, RunDecision>;

const no = [{ otherwise: false }] as const;
const lost = [{ otherwise: "lost" }] as const;
const noPrune = [{ otherwise: 0 }] as const;
const unowned = {
  parkSleep: lost, parkWait: lost, complete: lost, fail: lost,
  extend: lost, reserveAction: lost, recordStep: lost, backoff: lost,
};
const beforeSettlement = [
  { when: ({ ownership }: Settlement) => ownership === "lost", then: "lost" },
  { when: ({ ownership }: Settlement) => ownership === "selfCancelled", then: "selfCancelled" },
] as const;
const beforeParkOrBackoff = [
  ...beforeSettlement,
  { when: ({ misuse }: Settlement) => misuse, then: "failMisuse" },
  { when: ({ unresolvedAction }: Settlement) => unresolvedAction, then: "failUnknownOutcome" },
] as const;

const existing: RunCells["start"] = [
  { when: ({ equalInput }) => equalInput, then: "existing" },
  { otherwise: "differentInput" },
];
const beforeCancel: readonly Branch<RunFacts["cancel"], RunDecision["cancel"]>[] = [
  { when: ({ caller }) => caller === "alreadyCancelled", then: false },
  { when: ({ caller }) => caller === "staleStep", then: "lost" },
];
const cancel: RunCells["cancel"] = [...beforeCancel, { otherwise: "cancel" }];
const terminalCancel: RunCells["cancel"] = [...beforeCancel, { otherwise: false }];
const prune: RunCells["prune"] = [
  { when: ({ finishedBeforeCutoff }) => finishedBeforeCutoff, then: "prune" },
  { otherwise: 0 },
];

export const WORKFLOW_LIFECYCLE: Record<RunSource, RunCells> = {
  waiting: {
    ...unowned,
    claim: [
      { when: ({ scheduled }) => !scheduled, then: false },
      { when: ({ due }) => !due, then: false },
      { when: ({ wait }) => wait === "expired", then: "expireAndClaim" },
      { when: ({ wait }) => wait === "none", then: "claim" },
      { otherwise: "invalid" },
    ],
    retry: no,
    cancel,
    resume: [
      { when: ({ matchesWait, timed, beforeDeadline }) => matchesWait && (!timed || beforeDeadline), then: "resume" },
      { otherwise: "keep" },
    ],
    start: existing,
    prune: noPrune,
  },
  running: {
    claim: [{ when: ({ due }) => !due, then: false }, { otherwise: "claim" }],
    parkSleep: [
      ...beforeParkOrBackoff,
      { when: ({ eligible }) => eligible, then: "parkSleep" },
      { otherwise: "rejected" },
    ],
    parkWait: [
      ...beforeParkOrBackoff,
      { when: ({ eligible }) => !eligible, then: "rejected" },
      { when: ({ matchingInbox }) => matchingInbox, then: "consume" },
      { otherwise: "parkWait" },
    ],
    complete: [
      ...beforeSettlement,
      { when: ({ misuse, outstanding }) => misuse || outstanding, then: "failMisuse" },
      { when: ({ unresolvedAction }) => unresolvedAction, then: "failUnknownOutcome" },
      { when: ({ validOutput }) => !validOutput, then: "failOutput" },
      { otherwise: "complete" },
    ],
    fail: [{ when: ({ owned }) => owned, then: "fail" }, { otherwise: "lost" }],
    retry: no,
    cancel: [
      ...beforeCancel,
      { when: ({ caller }) => caller === "owningStep", then: "selfCancel" },
      { otherwise: "cancel" },
    ],
    resume: [{ otherwise: "keep" }],
    start: existing,
    extend: [
      { when: ({ owned }) => !owned, then: "lost" },
      { when: ({ withinRenewalCap }) => withinRenewalCap, then: "extend" },
      { otherwise: false },
    ],
    reserveAction: [
      { when: ({ owned }) => !owned, then: "lost" },
      { when: ({ eligible }) => eligible, then: "reserveAction" },
      { otherwise: "rejected" },
    ],
    recordStep: [
      { when: ({ owned }) => !owned, then: "lost" },
      { when: ({ eligible }) => eligible, then: "recordStep" },
      { otherwise: "rejected" },
    ],
    backoff: [
      ...beforeParkOrBackoff,
      { when: ({ eligible }) => eligible, then: "backoff" },
      { otherwise: "rejected" },
    ],
    prune: noPrune,
  },
  done: {
    ...unowned, claim: no, retry: no, cancel: terminalCancel, resume: [{ otherwise: "finished" }], start: existing, prune,
  },
  failed: {
    ...unowned,
    claim: no,
    retry: [
      { when: ({ reset }) => reset === "terminalError", then: "resetErrorAndRetry" },
      { when: ({ reset }) => reset === "unresolvedAction", then: "resetUnresolvedAndRetry" },
      { when: ({ reset }) => reset === "invalid", then: "invalid" },
      { otherwise: "retry" },
    ],
    cancel,
    resume: [{ otherwise: "keep" }],
    start: existing,
    prune: noPrune,
  },
  cancelled: {
    ...unowned, claim: no, retry: no, cancel: terminalCancel, resume: [{ otherwise: "finished" }], start: existing, prune,
  },
  missing: {
    ...unowned, claim: no, retry: no, cancel: terminalCancel, resume: [{ otherwise: "missing" }], start: [{ otherwise: "insert" }], prune: noPrune,
  },
};

export type StepKind = "query" | "mutation" | "action" | "sleep" | "wait";
export type StepStatus = "open" | "in_flight" | "retry" | "done" | "error";
type StepSource = StepStatus | "absent";
type Replay = { matches: boolean; blockedByUnresolved: boolean; hasBudget: boolean; hasRoom: boolean };
type Reservation = { matches: boolean; hasBudget: boolean; inherited: boolean; hasRoom: boolean };
type Outcome = { expected: boolean; eligible: boolean };
type StepFacts = {
  registerTimer: { hasRoom: boolean };
  answer: { matchesWait: boolean };
  reserveAction: Reservation;
  success: Outcome;
  terminalError: Outcome;
  backoff: Outcome;
  replay: Replay;
  operatorReset: { selected: boolean };
};
type StepDecision = {
  registerTimer: "registerSleep" | "registerWait" | "limit";
  answer: "settleWait";
  reserveAction: "admit" | "readmit" | "recoverReservation" | "limit";
  success: "recordSuccess" | "settleActionSuccess";
  terminalError: "recordError" | "settleActionError";
  backoff: "recordRetry" | "settleActionRetry";
  replay: "dispatch" | "reserve" | "recover" | "return" | "throw" | "register" | "hold" | "diverged" | "unknownOutcome" | "limit";
  operatorReset: "keep" | "resetError" | "resetUnresolved";
};
type StepCells = Table<StepFacts, { [K in keyof StepDecision]: StepDecision[K] | "invalid" | "rejected" }>;

const reject = [{ otherwise: "rejected" }] as const;
const keep = [{ otherwise: "keep" }] as const;
const invalid = [{ otherwise: "invalid" }] as const;
const noWrites = { registerTimer: reject, answer: reject, reserveAction: reject, success: reject, terminalError: reject, backoff: reject };
const invalidEntry = {
  registerTimer: invalid, answer: invalid, reserveAction: invalid, success: invalid, terminalError: invalid, backoff: invalid,
  replay: invalid, operatorReset: invalid,
};
const replayNew = [
  { when: ({ blockedByUnresolved }: Replay) => blockedByUnresolved, then: "unknownOutcome" },
  { when: ({ matches }: Replay) => !matches, then: "diverged" },
] as const;
const replayAbsent = [...replayNew, { when: ({ hasRoom }: Replay) => !hasRoom, then: "limit" }] as const;
const replaySettled = { when: ({ matches }: Replay) => !matches, then: "diverged" } as const;
const canRecord = ({ expected, eligible }: Outcome) => expected && eligible;
const canSettle = ({ expected }: Outcome) => expected;
const canReserve = ({ matches, hasBudget }: Reservation) => matches && hasBudget;

const functionEntry: StepCells = {
  ...noWrites,
  success: [{ when: canRecord, then: "recordSuccess" }, { otherwise: "rejected" }],
  terminalError: [{ when: canRecord, then: "recordError" }, { otherwise: "rejected" }],
  backoff: [{ when: canRecord, then: "recordRetry" }, { otherwise: "rejected" }],
  replay: [...replayNew, { otherwise: "dispatch" }],
  operatorReset: keep,
};
const terminalError: StepCells = {
  ...noWrites,
  replay: [replaySettled, { otherwise: "throw" }],
  operatorReset: [{ when: ({ selected }) => selected, then: "resetError" }, { otherwise: "keep" }],
};
const done: StepCells = { ...noWrites, replay: [replaySettled, { otherwise: "return" }], operatorReset: keep };
const functionSteps = {
  absent: { ...functionEntry, replay: [...replayAbsent, { otherwise: "dispatch" }] },
  open: invalidEntry,
  in_flight: invalidEntry,
  retry: functionEntry,
  error: terminalError,
  done,
} satisfies Record<StepSource, StepCells>;

export const WORKFLOW_STEP_LIFECYCLE: Record<StepKind, Record<StepSource, StepCells>> = {
  query: functionSteps,
  mutation: functionSteps,
  action: {
    absent: {
      ...noWrites,
      reserveAction: [
        { when: ({ hasRoom }) => !hasRoom, then: "limit" },
        { when: canReserve, then: "admit" },
        { otherwise: "rejected" },
      ],
      replay: [...replayAbsent, { otherwise: "reserve" }],
      operatorReset: keep,
    },
    open: invalidEntry,
    in_flight: {
      ...noWrites,
      reserveAction: [
        { when: (facts) => facts.inherited && canReserve(facts), then: "recoverReservation" },
        { otherwise: "rejected" },
      ],
      success: [{ when: canSettle, then: "settleActionSuccess" }, { otherwise: "rejected" }],
      terminalError: [{ when: canSettle, then: "settleActionError" }, { otherwise: "rejected" }],
      backoff: [{ when: canRecord, then: "settleActionRetry" }, { otherwise: "rejected" }],
      replay: [
        { when: ({ matches, hasBudget }) => !matches || !hasBudget, then: "unknownOutcome" },
        { otherwise: "recover" },
      ],
      operatorReset: [{ when: ({ selected }) => selected, then: "resetUnresolved" }, { otherwise: "keep" }],
    },
    retry: {
      ...noWrites,
      reserveAction: [{ when: canReserve, then: "readmit" }, { otherwise: "rejected" }],
      replay: [...replayNew, { otherwise: "reserve" }],
      operatorReset: keep,
    },
    error: terminalError,
    done,
  },
  sleep: {
    absent: {
      ...noWrites,
      registerTimer: [{ when: ({ hasRoom }) => hasRoom, then: "registerSleep" }, { otherwise: "limit" }],
      replay: [...replayAbsent, { otherwise: "register" }],
      operatorReset: keep,
    },
    open: invalidEntry, in_flight: invalidEntry, retry: invalidEntry, error: invalidEntry, done,
  },
  wait: {
    absent: {
      ...noWrites,
      registerTimer: [{ when: ({ hasRoom }) => hasRoom, then: "registerWait" }, { otherwise: "limit" }],
      replay: [...replayAbsent, { otherwise: "register" }],
      operatorReset: keep,
    },
    open: {
      ...noWrites,
      answer: [{ when: ({ matchesWait }) => matchesWait, then: "settleWait" }, { otherwise: "rejected" }],
      replay: [replaySettled, { otherwise: "hold" }],
      operatorReset: keep,
    },
    in_flight: invalidEntry, retry: invalidEntry, error: invalidEntry, done,
  },
};

function decide<F, D>(cell: Cell<F, D>, facts: F): D {
  for (const branch of cell) {
    if ("when" in branch && branch.when(facts)) return branch.then;
  }
  return (cell.at(-1) as { otherwise: D }).otherwise;
}

export function decideRun<K extends keyof RunFacts>(source: RunSource, operation: K, facts: RunFacts[K]) {
  const decision = decide<RunFacts[K], RunDecision[K]>(WORKFLOW_LIFECYCLE[source][operation], facts);
  if (decision === "invalid") throw new Error(`[logic-sdk] invalid workflow run state for ${operation}: ${source}`);
  return decision;
}

export function decideStep<K extends keyof StepFacts>(kind: StepKind, source: StepSource, operation: K, facts: StepFacts[K]) {
  const decision = decide<StepFacts[K], StepDecision[K] | "invalid" | "rejected">(WORKFLOW_STEP_LIFECYCLE[kind][source][operation], facts);
  if (decision === "invalid") throw new Error(`[logic-sdk] invalid workflow journal state: ${kind}/${source}`);
  return decision;
}
