import type { ResumeResult, SqlDatabase, WorkflowFailure, WorkflowRun } from "../core/types.ts";
import { workflowsNotImplemented, type StepKind, type StepStatus, type WorkflowCapability, type WorkflowClaim } from "../core/workflows.ts";

export interface RunKey {
  workflow: string;
  runId: string;
}

export type OwnedRun = WorkflowClaim;

export interface FunctionStep {
  step: string;
  kind: "query" | "mutation" | "action";
  fn: string;
  inputHash: string | null;
  unstableInput?: true;
  maxAttempts: number;
}

export interface JournalEntry {
  step: string;
  kind: StepKind;
  status: StepStatus;
  fn: string | null;
  wait: string | null;
  inputHash: string | null;
  attempts: number;
  maxAttempts: number;
  result: unknown;
  error: unknown;
  stepId: string | null;
}

export interface ReplaySnapshot {
  input: unknown;
  scope: object;
  depth: number;
  createdAt: string;
  journal: readonly JournalEntry[];
}

declare const selfCancellation: unique symbol;

export interface WorkflowMutationTransaction {
  db: unknown;
  owner: OwnedRun;
  step: string;
  /** Set only by the successful self-cancellation fence in this transaction attempt. */
  [selfCancellation]?: true;
}

type SelfCancelledTransaction = WorkflowMutationTransaction & { [selfCancellation]: true };

type ActionStep = FunctionStep & { kind: "action" };
type SettlingStep = (FunctionStep & { kind: "query" | "mutation" }) | (ActionStep & { reservationAttempt: number });
type MutationStep = FunctionStep & { kind: "mutation" };
export type WorkflowClock = () => number | null;
type Lost = "lost";
type Rejected = "rejected";
type FailedRun = { outcome: "failed"; failure: WorkflowFailure };
type StepOutcome = { result: unknown; error?: never } | { error: unknown; result?: never };
type Settlement = { misuse: boolean; unresolvedAction?: string };
type Completion = { output: unknown; failure?: never } | { failure: WorkflowFailure & { reason: "threw"; step?: never }; output?: never };

export interface WorkflowStore {
  get(tx: unknown, key: RunKey): Promise<WorkflowRun | null>;
  loadReplay(tx: unknown, run: OwnedRun): Promise<ReplaySnapshot | Lost>;
  reconcileStep(tx: unknown, run: OwnedRun, step: string): Promise<JournalEntry | null | Lost>;
  start(tx: unknown, key: RunKey, args: { input: unknown; scope: object; depth: number }, clock: WorkflowClock): Promise<{ runId: string; existing: boolean }>;
  resume(tx: unknown, key: RunKey, wait: string, value: object, clock: WorkflowClock): Promise<ResumeResult>;
  claim(tx: unknown, key: RunKey | undefined, clock: WorkflowClock): Promise<OwnedRun | false>;
  extend(tx: unknown, run: OwnedRun, clock: WorkflowClock): Promise<boolean | Lost>;
  parkSleep(tx: unknown, run: OwnedRun, step: string, time: { delay: number } | { at: Date }, clock: WorkflowClock, settlement?: Settlement): Promise<"parked" | Lost | Rejected | FailedRun>;
  parkWait(tx: unknown, run: OwnedRun, step: string, wait: string, timeout: number | undefined, clock: WorkflowClock, settlement?: Settlement): Promise<"parked" | Lost | Rejected | FailedRun | { value: object }>;
  reserveAction(tx: unknown, run: OwnedRun, step: ActionStep, clock: WorkflowClock, inheritedAttempt?: number): Promise<Lost | Rejected | FailedRun | { stepId: string; attempt: number }>;
  recordStep(tx: unknown, run: OwnedRun, step: SettlingStep, outcome: StepOutcome, clock: WorkflowClock, settlement?: Settlement): Promise<true | Lost | Rejected | FailedRun>;
  recordSelfCancelledStep(tx: SelfCancelledTransaction, step: MutationStep, result: unknown, clock: WorkflowClock): Promise<true | Rejected>;
  backoff(tx: unknown, run: OwnedRun, step: SettlingStep, error: unknown, clock: WorkflowClock, settlement?: Settlement): Promise<true | Lost | Rejected | FailedRun>;
  complete(tx: unknown, run: OwnedRun, completion: Completion, clock: WorkflowClock, settlement?: Settlement & { outstanding?: boolean }): Promise<true | Lost | FailedRun>;
  fail(tx: unknown, run: OwnedRun, failure: WorkflowFailure, clock: WorkflowClock): Promise<true | Lost>;
  retry(tx: unknown, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  cancel(tx: unknown, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  cancelOwnRun(tx: WorkflowMutationTransaction, clock: WorkflowClock): Promise<SelfCancelledTransaction | false | Lost>;
  prune(tx: unknown, before: Date): Promise<number>;
}

export function workflowStore(_sql: SqlDatabase, _capability: WorkflowCapability): WorkflowStore {
  return workflowsNotImplemented();
}
