import { AppError } from "../core/errors.ts";
import { canonical } from "../core/jobs.ts";
import { decodeWorkflowValue, encodeWorkflowValue } from "../core/workflow-values.ts";
import type { ResumeResult, SqlDatabase, WorkflowFailure, WorkflowRun } from "../core/types.ts";
import { decideRun, decideStep, type StepKind, type StepStatus, type WorkflowCapability, type WorkflowClaim } from "../core/workflows.ts";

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

const selfCancellation = Symbol("workflow self-cancellation");

export interface WorkflowClient {
  db: unknown;
  /** Only caller mutations can end while an admitted operation is awaiting validation. */
  check?(): void;
}

export interface WorkflowMutationTransaction extends WorkflowClient {
  owner: OwnedRun;
  step: string;
  /** Set only by the successful self-cancellation fence in this transaction attempt. */
  [selfCancellation]?: true;
}

export type SelfCancelledTransaction = WorkflowMutationTransaction & { [selfCancellation]: true };

export function isSelfCancelled(tx: WorkflowMutationTransaction | undefined): tx is SelfCancelledTransaction {
  return tx?.[selfCancellation] === true;
}

type ActionStep = FunctionStep & { kind: "action" };
type MutationStep = FunctionStep & { kind: "mutation" };
export type SettlingStep = (FunctionStep & { kind: "query" }) | MutationStep | (ActionStep & { reservationAttempt: number });
export type WorkflowClock = () => number | null;
type Lost = "lost";
type Rejected = "rejected";
type FailedRun = { outcome: "failed"; failure: WorkflowFailure };
type Recorded = true | Lost | Rejected | FailedRun;
type StepOutcome = { result: unknown; error?: never } | { error: unknown; result?: never };
type Settlement = { misuse: boolean; misuseMessage?: string };
type Completion = { output: unknown; failure?: never } | { failure: WorkflowFailure & { reason: "threw"; step?: never }; output?: never };

export interface WorkflowStore {
  get(tx: WorkflowClient, key: RunKey): Promise<WorkflowRun | null>;
  loadReplay(tx: WorkflowClient, run: OwnedRun): Promise<ReplaySnapshot | Lost>;
  owns(tx: WorkflowClient, run: OwnedRun): Promise<boolean>;
  reconcileStep(tx: WorkflowClient, run: OwnedRun, step: string): Promise<JournalEntry | null | Lost>;
  start(tx: WorkflowClient, key: RunKey, args: { input: string | null; scope: string; depth: number }, clock: WorkflowClock): Promise<{ runId: string; existing: boolean }>;
  resume(tx: WorkflowClient, key: RunKey, wait: string, value: unknown, clock: WorkflowClock): Promise<ResumeResult>;
  lockDue(tx: WorkflowClient, clock: WorkflowClock): Promise<RunRow | undefined>;
  claimLocked(tx: WorkflowClient, row: RunRow, clock: WorkflowClock): Promise<OwnedRun | false>;
  claim(tx: WorkflowClient, key: RunKey | undefined, clock: WorkflowClock): Promise<OwnedRun | false>;
  extend(tx: WorkflowClient, run: OwnedRun, clock: WorkflowClock): Promise<boolean | Lost>;
  parkSleep(tx: WorkflowClient, run: OwnedRun, step: string, time: { delay: number } | { at: Date }, clock: WorkflowClock, settlement?: Settlement): Promise<"parked" | Lost | Rejected | FailedRun>;
  parkWait(tx: WorkflowClient, run: OwnedRun, step: string, wait: string, timeout: number | undefined, clock: WorkflowClock, settlement?: Settlement): Promise<"parked" | Lost | Rejected | FailedRun | { value: object }>;
  reserveAction(tx: WorkflowClient, run: OwnedRun, step: ActionStep, clock: WorkflowClock, inheritedAttempt?: number): Promise<Lost | Rejected | FailedRun | { stepId: string; attempt: number }>;
  /** A mutation's record hook rolls back its transaction if this does not apply. */
  recordStep(tx: WorkflowClient, run: OwnedRun, step: SettlingStep, outcome: StepOutcome, clock: WorkflowClock, settlement?: Settlement): Promise<true | Lost | Rejected | FailedRun>;
  recordSelfCancelledStep(tx: SelfCancelledTransaction, step: MutationStep, result: unknown, clock: WorkflowClock): Promise<true | Rejected>;
  recordFailure(tx: WorkflowClient, run: OwnedRun, step: SettlingStep, error: unknown, retryable: boolean, clock: WorkflowClock, settlement: Settlement): Promise<true | "backedOff" | Lost | Rejected | FailedRun>;
  backoff(tx: WorkflowClient, run: OwnedRun, step: SettlingStep, error: unknown, clock: WorkflowClock, settlement?: Settlement): Promise<true | Lost | Rejected | FailedRun>;
  complete(tx: WorkflowClient, run: OwnedRun, completion: Completion, clock: WorkflowClock, settlement?: Settlement & { outstanding?: boolean }): Promise<true | Lost | FailedRun>;
  fail(tx: WorkflowClient, run: OwnedRun, failure: WorkflowFailure, clock: WorkflowClock): Promise<true | Lost>;
  retry(tx: WorkflowClient, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  cancel(tx: WorkflowClient, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  cancelOwnRun(tx: WorkflowMutationTransaction, clock: WorkflowClock): Promise<SelfCancelledTransaction | false | Lost>;
  prune(tx: WorkflowClient, cutoff: number): Promise<number>;
}

type Timestamp = number | string;
type RunRow = {
  workflow: string;
  run_id: string;
  status: WorkflowRun["status"];
  input: string | null;
  output: string | null;
  error: string | null;
  scope: string;
  depth: number;
  waiting_for: string | null;
  wait_step: string | null;
  deadline: Timestamp | null;
  available_at: Timestamp | null;
  created_at: Timestamp;
  finished_at: Timestamp | null;
};
type StepRow = {
  step: string;
  kind: StepKind;
  fn: string | null;
  wait: string | null;
  input_hash: string | null;
  status: StepStatus;
  attempts: number;
  max_attempts: number;
  result: string | null;
  error: string | null;
  step_id: string | null;
  reservation_receipt: string | null;
};
type StepOutcomeRow = Pick<StepRow, "status" | "attempts" | "result" | "error"> & { reservation_receipt?: string };

const keyOf = ({ workflow, runId }: RunKey) => [workflow, runId];
const receiptOf = (run: OwnedRun) => [...keyOf(run), run.receipt];
const iso = (value: Timestamp) => new Date(value).toISOString();
const readFailure = (text: string) => decodeWorkflowValue(text) as WorkflowFailure;

function runView(row: RunRow): WorkflowRun {
  const base = { name: row.workflow, runId: row.run_id, input: decodeWorkflowValue(row.input), createdAt: iso(row.created_at) };
  switch (row.status) {
    case "waiting":
      return { ...base, status: row.status, finishedAt: null, waitingFor: row.waiting_for, deadline: row.deadline === null ? null : iso(row.deadline) };
    case "running":
      return { ...base, status: row.status, finishedAt: null };
    case "cancelled":
      return { ...base, status: row.status, finishedAt: iso(row.finished_at!) };
    case "failed":
      return { ...base, status: row.status, error: readFailure(row.error!), finishedAt: iso(row.finished_at!) };
    case "done":
      return { ...base, status: row.status, output: decodeWorkflowValue(row.output), finishedAt: iso(row.finished_at!) };
  }
}

const journalView = (row: StepRow): JournalEntry => ({
  step: row.step, kind: row.kind, status: row.status, fn: row.fn, wait: row.wait, inputHash: row.input_hash,
  attempts: row.attempts, maxAttempts: row.max_attempts, result: decodeWorkflowValue(row.result),
  error: decodeWorkflowValue(row.error), stepId: row.step_id,
});

const matches = (entry: StepRow, step: FunctionStep) =>
  entry.kind === step.kind && entry.fn === step.fn && (step.unstableInput || entry.input_hash === step.inputHash);

function requireRow(rows: readonly unknown[], operation: string) {
  if (!rows.length) throw new Error(`[logic-sdk] workflow ${operation} did not affect its locked row.`);
}

export function workflowStore(sql: SqlDatabase, { statements, lease, backoff }: WorkflowCapability): WorkflowStore {
  const query = async <Row>(tx: WorkflowClient, text: string, params: unknown[]): Promise<Row[]> => {
    tx.check?.();
    return (await sql.query(tx.db, text, params)) as Row[];
  };
  const one = async <Row>(tx: WorkflowClient, text: string, params: unknown[]) => (await query<Row>(tx, text, params))[0];
  const lock = (tx: WorkflowClient, key: RunKey) => one<RunRow>(tx, statements.lockRun, keyOf(key));
  const lockOwned = (tx: WorkflowClient, run: OwnedRun) => one<RunRow>(tx, statements.lockOwnedRun, receiptOf(run));
  const getStep = (tx: WorkflowClient, key: RunKey, step: string) => one<StepRow>(tx, statements.getStep, [...keyOf(key), step]);
  const inFlight = async (tx: WorkflowClient, key: RunKey) =>
    (await one<{ step: string }>(tx, statements.inFlight, keyOf(key)))?.step;
  const lockDue = (tx: WorkflowClient, clock: WorkflowClock) => one<RunRow>(tx, statements.lockDueRun, [clock()]);
  const nowOf = async (tx: WorkflowClient, clock: WorkflowClock) =>
    (await one<{ now: Timestamp }>(tx, statements.clock, [clock()]))!.now;
  const timeFacts = async (tx: WorkflowClient, row: RunRow, now: Timestamp) => {
    const facts = (await one<{ due: boolean | null; before_deadline: boolean | null }>(
      tx, statements.clockFacts, [now, row.available_at, row.deadline],
    ))!;
    return { due: Boolean(facts.due), beforeDeadline: Boolean(facts.before_deadline) };
  };
  const later = async (tx: WorkflowClient, now: Timestamp, seconds: number) =>
    (await one<{ at: Timestamp }>(tx, statements.addDelay, [now, String(seconds)]))!.at;
  const hasRoom = async (tx: WorkflowClient, key: RunKey) =>
    Number((await one<{ count: string | number }>(tx, statements.countSteps, keyOf(key)))!.count) < 1_000;

  const settlementFacts = (settlement?: Settlement, unresolvedAction?: string) => ({
    ownership: "owned" as const,
    misuse: Boolean(settlement?.misuse),
    unresolvedAction: unresolvedAction !== undefined,
  });
  const failureOf = (decision: "failMisuse" | "failUnknownOutcome", settlement?: Settlement, unresolvedAction?: string): WorkflowFailure =>
    decision === "failMisuse"
      ? { reason: "misuse", message: settlement?.misuseMessage ?? "The workflow handler must await each durable call before starting another or returning." }
      : { reason: "unknownOutcome", message: `The outcome of action ${unresolvedAction} is unknown.`, step: unresolvedAction! };
  async function failAt(tx: WorkflowClient, run: OwnedRun, failure: WorkflowFailure, now: Timestamp): Promise<FailedRun> {
    requireRow(await query(tx, statements.failAt, [encodeWorkflowValue(failure, "workflow failure"), now, ...receiptOf(run)]), "failure");
    return { outcome: "failed", failure };
  }
  async function fail(tx: WorkflowClient, run: OwnedRun, failure: WorkflowFailure, clock: WorkflowClock): Promise<true | Lost> {
    if (!await lockOwned(tx, run)) return "lost";
    return failOwned(tx, run, failure, clock);
  }

  async function failOwned(tx: WorkflowClient, run: OwnedRun, failure: WorkflowFailure, clock: WorkflowClock): Promise<true | Lost> {
    const owned = Boolean(await one(tx, statements.fail, [
      ...receiptOf(run), encodeWorkflowValue(failure, "workflow failure"), clock(),
    ]));
    return decideRun("running", "fail", { owned }) === "fail" ? true : "lost";
  }
  const limitFailure: WorkflowFailure = { reason: "limit", message: "The workflow journal is limited to 1,000 steps." };

  async function insertStep(tx: WorkflowClient, key: RunKey, step: StepRow, now: Timestamp, receipt: string | null) {
    const terminal = step.status === "done" || step.status === "error";
    const rows = await query(tx, statements.insertStep, [
      ...keyOf(key), step.step, step.kind, step.fn, step.wait, step.input_hash, step.status, step.attempts, step.max_attempts,
      step.result, step.error, step.step_id, now, terminal ? now : null, receipt, step.reservation_receipt,
    ]);
    requireRow(rows, "journal insertion");
  }

  async function updateStep(tx: WorkflowClient, key: RunKey, previous: StepRow, outcome: StepOutcomeRow, now: Timestamp, receipt: string | null) {
    const terminal = outcome.status === "done" || outcome.status === "error";
    const rows = await query(tx, statements.updateStep, [
      outcome.status, outcome.attempts, outcome.result, outcome.error, terminal ? now : null,
      ...keyOf(key), previous.step, previous.kind, previous.status, previous.attempts, receipt, outcome.reservation_receipt ?? null,
    ]);
    requireRow(rows, "journal update");
  }

  async function answerWait(tx: WorkflowClient, key: RunKey, entry: StepRow, value: string, now: Timestamp) {
    await updateStep(tx, key, entry, { status: "done", attempts: 0, result: value, error: null }, now, null);
  }

  const timerEntry = (step: string, kind: "sleep" | "wait", wait: string | null, status: "done" | "open", result: string | null): StepRow =>
    ({ step, kind, fn: null, wait, input_hash: null, status, attempts: 0, max_attempts: 0, result, error: null, step_id: null, reservation_receipt: null });

  const functionEntry = (step: FunctionStep, outcome: StepOutcomeRow, stepId: string | null): StepRow => ({
    ...outcome, step: step.step, kind: step.kind, fn: step.fn, wait: null,
    input_hash: step.inputHash, max_attempts: step.maxAttempts, step_id: stepId, reservation_receipt: outcome.reservation_receipt ?? null,
  });

  async function park(
    tx: WorkflowClient, run: OwnedRun, step: string,
    timer: { kind: "sleep"; time: { delay: number } | { at: Date } } | { kind: "wait"; wait: string; timeout: number | undefined },
    clock: WorkflowClock, settlement?: Settlement,
  ): Promise<"parked" | Lost | Rejected | FailedRun | { value: object }> {
    if (!await lockOwned(tx, run)) return "lost";
    const unresolvedAction = await inFlight(tx, run);
    const entry = await getStep(tx, run, step);
    const registration = decideStep(entry?.kind ?? timer.kind, entry?.status ?? "absent", "registerTimer", {
      hasRoom: Boolean(entry) || await hasRoom(tx, run),
    });
    const eligible = registration !== "rejected";
    const inbox = timer.kind === "wait" && registration === "registerWait"
      ? await one<{ seq: number; value: string }>(tx, statements.oldestInbox, [...keyOf(run), timer.wait])
      : undefined;
    const now = await nowOf(tx, clock);
    const facts = { ...settlementFacts(settlement, unresolvedAction), eligible };
    const decision = timer.kind === "sleep"
      ? decideRun("running", "parkSleep", facts)
      : decideRun("running", "parkWait", { ...facts, matchingInbox: Boolean(inbox) });
    switch (decision) {
      case "failMisuse":
      case "failUnknownOutcome":
        return failAt(tx, run, failureOf(decision, settlement, unresolvedAction), now);
      case "rejected":
        return "rejected";
    }
    if (registration === "limit") return failAt(tx, run, limitFailure, now);
    if (timer.kind === "sleep") {
      let at: Timestamp;
      if ("delay" in timer.time) at = await later(tx, now, timer.time.delay);
      else {
        const requested = timer.time.at.getTime();
        at = (await one<{ at: Timestamp }>(tx, statements.sleepAt, [now, requested]))!.at;
      }
      await insertStep(tx, run, timerEntry(step, "sleep", null, "done", null), now, run.receipt);
      requireRow(await query(tx, statements.parkSleep, [at, ...receiptOf(run)]), "sleep");
      return "parked";
    }
    if (decision === "consume") {
      await insertStep(tx, run, timerEntry(step, "wait", timer.wait, "done", inbox!.value), now, run.receipt);
      requireRow(await query(tx, statements.deleteInboxValue, [...keyOf(run), inbox!.seq]), "inbox consumption");
      return { value: decodeWorkflowValue(inbox!.value) as object };
    }
    const deadline = timer.timeout === undefined ? null : await later(tx, now, timer.timeout);
    await insertStep(tx, run, timerEntry(step, "wait", timer.wait, "open", null), now, run.receipt);
    requireRow(await query(tx, statements.parkWait, [timer.wait, step, deadline, Number(timer.timeout !== undefined), ...receiptOf(run)]), "wait registration");
    return "parked";
  }

  async function settleStep(
    tx: WorkflowClient, run: OwnedRun, step: SettlingStep | MutationStep, outcome: StepOutcome, clock: WorkflowClock,
    operation: "recordStep" | "backoff", settlement?: Settlement, selfCancelled?: boolean,
  ): Promise<Recorded>;
  async function settleStep(
    tx: WorkflowClient, run: OwnedRun, step: SettlingStep, outcome: StepOutcome, clock: WorkflowClock,
    operation: "retryableFailure", settlement: Settlement,
  ): Promise<Recorded | "backedOff">;
  async function settleStep(
    tx: WorkflowClient, run: OwnedRun, step: SettlingStep, outcome: StepOutcome, clock: WorkflowClock,
    operation: "recordStep" | "backoff" | "retryableFailure", settlement?: Settlement, selfCancelled = false,
  ): Promise<Recorded | "backedOff"> {
    if (!selfCancelled && !await lockOwned(tx, run)) return "lost";
    const entry = await getStep(tx, run, step.step);
    const action = step.kind === "action";
    if (!action && await inFlight(tx, run) !== undefined) return "rejected";
    const previousAttempts = entry?.attempts ?? 0;
    const maxAttempts = entry?.max_attempts ?? step.maxAttempts;
    const attempts = previousAttempts + (action ? 0 : 1);
    const hasTryLeft = attempts < maxAttempts;
    const retry = operation === "backoff" || (operation === "retryableFailure" && hasTryLeft);
    const expected = (!entry || matches(entry, step)) && (!action || (entry?.reservation_receipt === run.receipt && step.reservationAttempt === previousAttempts));
    const journalOperation = retry ? "backoff" : "error" in outcome ? "terminalError" : "success";
    const journal = decideStep(entry?.kind ?? step.kind, entry?.status ?? "absent", journalOperation, {
      expected,
      eligible: retry ? hasTryLeft : attempts <= maxAttempts,
    });
    const eligible = journal !== "rejected";
    const decision = retry
      ? decideRun("running", "backoff", { ...settlementFacts(settlement), eligible })
      : decideRun("running", "recordStep", { owned: true, eligible });
    const full = eligible && !entry && !await hasRoom(tx, run);
    const now = await nowOf(tx, clock);
    if (!eligible) return "rejected";
    if (full) return selfCancelled ? "rejected" : failAt(tx, run, limitFailure, now);

    const status = journal === "recordSuccess" || journal === "settleActionSuccess" ? "done"
      : journal === "recordRetry" || journal === "settleActionRetry" ? "retry" : "error";
    const result: StepOutcomeRow = {
      attempts,
      status,
      result: status === "done" ? encodeWorkflowValue(outcome.result, "workflow step result") : null,
      error: status === "done" ? null : encodeWorkflowValue(outcome.error, "workflow step error"),
    };
    const receipt = selfCancelled ? null : run.receipt;
    if (entry) await updateStep(tx, run, entry, result, now, receipt);
    else await insertStep(tx, run, functionEntry(step, result, null), now, receipt);

    if (!selfCancelled && (decision === "failMisuse" || settlement?.misuse))
      return failAt(tx, run, failureOf("failMisuse", settlement), now);
    if (decision === "backoff") {
      requireRow(await query(tx, statements.backoff, [await later(tx, now, backoff(attempts)), ...receiptOf(run)]), "backoff");
      if (operation === "retryableFailure") return "backedOff";
    }
    return true;
  }

  async function claimLocked(tx: WorkflowClient, row: RunRow, clock: WorkflowClock): Promise<OwnedRun | false> {
    const target = { workflow: row.workflow, runId: row.run_id };
    const now = await nowOf(tx, clock);
    const facts = await timeFacts(tx, row, now);
    const decision = decideRun(row.status, "claim", {
      scheduled: row.available_at !== null, due: facts.due,
      wait: row.wait_step === null ? "none" : row.deadline !== null && !facts.beforeDeadline ? "expired" : "open",
    });
    if (!decision) return false;
    const receipt = crypto.randomUUID();
    if (!await one(tx, statements.claim, [receipt, now, await later(tx, now, lease), ...keyOf(target)])) return false;
    if (decision === "expireAndClaim") {
      const entry = await getStep(tx, target, row.wait_step!);
      await answerWait(tx, target, entry!, "null", now);
    }
    return { ...target, receipt };
  }

  return {
    async get(tx, key) {
      const row = await one<RunRow>(tx, statements.getRun, keyOf(key));
      return row ? runView(row) : null;
    },

    async loadReplay(tx, run) {
      const row = await one<Pick<RunRow, "input" | "scope" | "depth" | "created_at">>(tx, statements.loadReplay, receiptOf(run));
      if (!row) return "lost";
      const journal = await query<StepRow>(tx, statements.listSteps, keyOf(run));
      return {
        input: decodeWorkflowValue(row.input), scope: decodeWorkflowValue(row.scope) as object,
        depth: row.depth, createdAt: iso(row.created_at), journal: journal.map(journalView),
      };
    },

    async owns(tx, run) {
      return Boolean(await lockOwned(tx, run));
    },

    async reconcileStep(tx, run, step) {
      if (!await lockOwned(tx, run)) return "lost";
      const row = await getStep(tx, run, step);
      return row ? journalView(row) : null;
    },

    async start(tx, key, args, clock) {
      const { input, scope } = args;
      for (;;) {
        const inserted = await one(tx, statements.insertRun, [...keyOf(key), input, scope, args.depth, clock()]);
        if (inserted) return { runId: key.runId, existing: false };
        // Prune can win after a conflict and before this read finds the row.
        const row = await lock(tx, key);
        if (!row) continue;
        const decision = decideRun(row.status, "start", {
          equalInput: (row.input === null ? null : canonical(JSON.parse(row.input))) === input,
        });
        if (decision === "differentInput") throw new AppError("rejected", `${key.workflow}.differentInput`);
        return { runId: key.runId, existing: true };
      }
    },

    async resume(tx, key, wait, value, clock) {
      const encoded = encodeWorkflowValue(value, "workflow wait value")!;
      const row = await lock(tx, key);
      if (!row) return "missing";
      const matchesWait = row.waiting_for === wait;
      const entry = matchesWait ? await getStep(tx, key, row.wait_step!) : undefined;
      const now = await nowOf(tx, clock);
      const timed = row.deadline !== null;
      const beforeDeadline = timed && matchesWait && (await timeFacts(tx, row, now)).beforeDeadline;
      switch (decideRun(row.status, "resume", { matchesWait, timed, beforeDeadline })) {
        case "resume":
          await answerWait(tx, key, entry!, encoded, now);
          requireRow(await query(tx, statements.settleWait, [now, ...keyOf(key), row.wait_step]), "wait resumption");
          return "resumed";
        case "keep":
          requireRow(await query(tx, statements.keep, [...keyOf(key), wait, encoded]), "inbox append");
          return "kept";
        case "finished": return "finished";
        case "missing": return "missing";
      }
    },

    lockDue,
    claimLocked,
    async claim(tx, key, clock) {
      const row = key ? await lock(tx, key) : await lockDue(tx, clock);
      return row ? claimLocked(tx, row, clock) : false;
    },

    async extend(tx, run, clock) {
      const row = await one<{ extended: boolean | number }>(tx, statements.extend, [clock(), lease, ...receiptOf(run)]);
      const decision = decideRun("running", "extend", { owned: !!row, withinRenewalCap: Boolean(row?.extended) });
      return decision === "lost" ? "lost" : decision === "extend";
    },

    parkSleep: (tx, run, step, time, clock, settlement) =>
      park(tx, run, step, { kind: "sleep", time }, clock, settlement) as Promise<"parked" | Lost | Rejected | FailedRun>,
    parkWait: (tx, run, step, wait, timeout, clock, settlement) =>
      park(tx, run, step, { kind: "wait", wait, timeout }, clock, settlement),

    async reserveAction(tx, run, step, clock, inheritedAttempt) {
      if (!await lockOwned(tx, run)) return "lost";
      const entry = await getStep(tx, run, step.step);
      const spent = entry?.attempts ?? 0;
      if (entry?.status !== "in_flight" && await inFlight(tx, run) !== undefined) return "rejected";
      const decision = decideStep(entry?.kind ?? "action", entry?.status ?? "absent", "reserveAction", {
        matches: !entry || matches(entry, step),
        hasBudget: spent < (entry?.max_attempts ?? step.maxAttempts),
        inherited: inheritedAttempt === spent && entry?.reservation_receipt !== run.receipt,
        hasRoom: Boolean(entry) || await hasRoom(tx, run),
      });
      if (decideRun("running", "reserveAction", { owned: true, eligible: decision !== "rejected" }) === "rejected")
        return "rejected";
      const now = await nowOf(tx, clock);
      if (decision === "limit") return failAt(tx, run, limitFailure, now);
      const stepId = entry ? entry.step_id! : crypto.randomUUID();
      const attempt = spent + 1;
      const result = { status: "in_flight" as const, attempts: attempt, result: null, error: null, reservation_receipt: run.receipt };
      if (decision === "admit") await insertStep(tx, run, functionEntry(step, result, stepId), now, run.receipt);
      else await updateStep(tx, run, entry!, result, now, run.receipt);
      return { stepId, attempt };
    },

    recordStep: (tx, run, step, outcome, clock, settlement) => settleStep(tx, run, step, outcome, clock, "recordStep", settlement),

    async recordSelfCancelledStep(tx, step, result, clock) {
      if (tx.step !== step.step) return "rejected";
      const recorded = await settleStep(tx, tx.owner, step, { result }, clock, "recordStep", undefined, true);
      return recorded === true ? true : "rejected";
    },

    recordFailure: (tx, run, step, error, retryable, clock, settlement) => retryable
      ? settleStep(tx, run, step, { error }, clock, "retryableFailure", settlement)
      : settleStep(tx, run, step, { error }, clock, "recordStep", settlement),

    backoff: (tx, run, step, error, clock, settlement) => settleStep(tx, run, step, { error }, clock, "backoff", settlement),

    async complete(tx, run, completion, clock, settlement) {
      if (!await lockOwned(tx, run)) return "lost";
      const unresolvedAction = await inFlight(tx, run);
      let invalidOutput = completion.failure;
      let output: string | null = null;
      if (!invalidOutput) {
        try {
          output = encodeWorkflowValue(completion.output, "workflow output");
        } catch (error) {
          invalidOutput = { reason: "threw", message: (error as Error).message };
        }
      }
      const decision = decideRun("running", "complete", {
        ...settlementFacts(settlement, unresolvedAction), outstanding: Boolean(settlement?.outstanding), validOutput: !invalidOutput,
      });
      if (decision === "complete") return await one(tx, statements.complete, [...receiptOf(run), output, clock()]) ? true : "lost";
      if (decision === "lost" || decision === "selfCancelled") return "lost";
      const failure = decision === "failOutput" ? invalidOutput! : failureOf(decision, settlement, unresolvedAction);
      return await failOwned(tx, run, failure, clock) === "lost" ? "lost" : { outcome: "failed", failure };
    },

    fail,

    async retry(tx, key, clock) {
      const row = await lock(tx, key);
      if (!row || row.status !== "failed") return false;
      const failure = readFailure(row.error!);
      const reset = failure.reason === "threw" && failure.step !== undefined ? "terminalError"
        : failure.reason === "unknownOutcome" ? "unresolvedAction" : "keep";
      const entry = reset === "keep" || failure.step === undefined ? undefined : await getStep(tx, key, failure.step);
      const stepDecision = entry && decideStep(entry.kind, entry.status, "operatorReset", { selected: true });
      const valid = reset === "keep" || (reset === "terminalError" ? stepDecision === "resetError" : stepDecision === "resetUnresolved");
      const now = await nowOf(tx, clock);
      const decision = decideRun(row.status, "retry", { reset: valid ? reset : "invalid" });
      if (decision === "resetErrorAndRetry" || decision === "resetUnresolvedAndRetry") {
        const outcome = { status: decision === "resetErrorAndRetry" ? "retry" : "in_flight", attempts: 0, error: null, result: null } as const;
        await updateStep(tx, key, entry!, outcome, now, null);
      }
      requireRow(await query(tx, statements.retry, [now, ...keyOf(key)]), "retry");
      return true;
    },

    async cancel(tx, key, clock) {
      const row = await lock(tx, key);
      if (decideRun(row?.status ?? "missing", "cancel", { caller: "external" }) !== "cancel") return false;
      const now = await nowOf(tx, clock);
      requireRow(await query(tx, statements.cancel, [now, ...keyOf(key)]), "cancellation");
      await query(tx, statements.clearInbox, keyOf(key));
      return true;
    },

    async cancelOwnRun(tx, clock) {
      const caller = tx[selfCancellation] ? "alreadyCancelled"
        : await lockOwned(tx, tx.owner) && await one(tx, statements.cancelOwnRun, [...receiptOf(tx.owner), clock()]) ? "owningStep" : "staleStep";
      const decision = decideRun("running", "cancel", { caller });
      if (decision === false || decision === "lost") return decision;
      await query(tx, statements.clearInbox, keyOf(tx.owner));
      return Object.assign(tx, { [selfCancellation]: true as const });
    },

    async prune(tx, cutoff) {
      const candidates = await query<Pick<RunRow, "workflow" | "run_id" | "status">>(tx, statements.lockPrunable, [cutoff]);
      let deleted = 0;
      for (const row of candidates) {
        if (decideRun(row.status, "prune", { finishedBeforeCutoff: true }) !== "prune") continue;
        const key = [row.workflow, row.run_id];
        await query(tx, statements.deleteSteps, key);
        await query(tx, statements.clearInbox, key);
        requireRow(await query(tx, statements.prune, [...key, cutoff]), "prune");
        deleted++;
      }
      return deleted;
    },
  };
}
