import { AppError } from "../core/errors.ts";
import { canonical } from "../core/jobs.ts";
import type { ResumeResult, SqlDatabase, WorkflowFailure, WorkflowRun } from "../core/types.ts";
import { decodeWorkflowValue, encodeWorkflowValue } from "../core/workflow-values.ts";
import {
  decideRun,
  decideSettlement,
  decideStart,
  decideStep,
  type StepKind,
  type StepStatus,
  type WorkflowCapability,
  type WorkflowClaim,
} from "../core/workflows.ts";

interface RunKey {
  workflow: string;
  runId: string;
}

export type OwnedRun = WorkflowClaim;

interface FunctionStep {
  step: string;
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
}

interface ReplaySnapshot {
  input: unknown;
  scope: object;
  depth: number;
  createdAt: string;
  journal: readonly JournalEntry[];
}

export type SettlingStep = FunctionStep & { reservationAttempt: number };
export type WorkflowClock = () => number | null;
type Lost = "lost";
type Rejected = "rejected";
type FailedRun = { outcome: "failed"; failure: WorkflowFailure };
type Recorded = true | Lost | Rejected | FailedRun | "backedOff";
type StepOutcome = { result: unknown; error?: never } | { error: unknown; result?: never };
type Settlement = { misuse: boolean; misuseMessage?: string };
type Completion =
  | { output: unknown; failure?: never }
  | { failure: WorkflowFailure & { reason: "threw"; step?: never }; output?: never };

export interface WorkflowStore {
  get(tx: unknown, key: RunKey): Promise<WorkflowRun | null>;
  loadReplay(tx: unknown, run: OwnedRun): Promise<ReplaySnapshot | Lost>;
  start(
    tx: unknown,
    key: RunKey,
    args: { input: string | null; scope: string; depth: number },
    clock: WorkflowClock,
  ): Promise<{ runId: string; existing: boolean }>;
  resume(tx: unknown, key: RunKey, wait: string, value: unknown, clock: WorkflowClock): Promise<ResumeResult>;
  sampleClock(tx: unknown, clock: WorkflowClock): Promise<Timestamp>;
  lockDue(tx: unknown, cutoff: Timestamp): Promise<RunRow | undefined>;
  claimLocked(tx: unknown, row: RunRow, clock: WorkflowClock): Promise<OwnedRun | false>;
  claim(tx: unknown, key: RunKey, clock: WorkflowClock): Promise<OwnedRun | false>;
  defer(tx: unknown, run: OwnedRun, clock: WorkflowClock, delay?: number): Promise<boolean>;
  extend(tx: unknown, run: OwnedRun, clock: WorkflowClock): Promise<boolean | Lost>;
  parkSleep(
    tx: unknown,
    run: OwnedRun,
    step: string,
    time: { delay: number; at?: never } | { at: Date; delay?: never },
    clock: WorkflowClock,
    settlement?: Settlement,
  ): Promise<"parked" | Lost | Rejected | FailedRun>;
  parkWait(
    tx: unknown,
    run: OwnedRun,
    step: string,
    wait: string,
    timeout: number | undefined,
    clock: WorkflowClock,
    settlement?: Settlement,
  ): Promise<"parked" | Lost | Rejected | FailedRun | { value: object }>;
  reserve(
    tx: unknown,
    run: OwnedRun,
    step: FunctionStep,
    clock: WorkflowClock,
    inheritedAttempt?: number,
  ): Promise<Lost | Rejected | FailedRun | { stepId: string; attempt: number }>;
  recordStep(
    tx: unknown,
    run: OwnedRun,
    step: SettlingStep,
    outcome: StepOutcome,
    clock: WorkflowClock,
    settlement: Settlement,
  ): Promise<Recorded>;
  recordFailure(
    tx: unknown,
    run: OwnedRun,
    step: SettlingStep,
    error: unknown,
    retryable: boolean,
    clock: WorkflowClock,
    settlement: Settlement,
  ): Promise<Recorded>;
  complete(
    tx: unknown,
    run: OwnedRun,
    completion: Completion,
    clock: WorkflowClock,
    settlement?: Settlement,
  ): Promise<true | Lost | FailedRun>;
  fail(tx: unknown, run: OwnedRun, failure: WorkflowFailure, clock: WorkflowClock): Promise<true | Lost>;
  retry(tx: unknown, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  cancel(tx: unknown, key: RunKey, clock: WorkflowClock): Promise<boolean>;
  prune(tx: unknown, cutoff: number): Promise<number>;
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
  const base = {
    name: row.workflow,
    runId: row.run_id,
    input: decodeWorkflowValue(row.input),
    createdAt: iso(row.created_at),
  };

  switch (row.status) {
    case "waiting":
      return {
        ...base,
        status: row.status,
        finishedAt: null,
        waitingFor: row.waiting_for,
        deadline: row.deadline === null ? null : iso(row.deadline),
      };
    case "running":
      return { ...base, status: row.status, finishedAt: null };
    case "cancelled":
      return { ...base, status: row.status, finishedAt: iso(row.finished_at!) };
    case "failed":
      return { ...base, status: row.status, error: readFailure(row.error!), finishedAt: iso(row.finished_at!) };
    case "done":
      return {
        ...base,
        status: row.status,
        output: decodeWorkflowValue(row.output),
        finishedAt: iso(row.finished_at!),
      };
  }
}

const journalView = (row: StepRow): JournalEntry => ({
  step: row.step,
  kind: row.kind,
  status: row.status,
  fn: row.fn,
  wait: row.wait,
  inputHash: row.input_hash,
  attempts: row.attempts,
  maxAttempts: row.max_attempts,
  result: decodeWorkflowValue(row.result),
  error: decodeWorkflowValue(row.error),
});

const matches = (entry: StepRow, step: FunctionStep) =>
  entry.kind === "fn" && entry.fn === step.fn && (step.unstableInput || entry.input_hash === step.inputHash);

function requireRow(rows: readonly unknown[], operation: string) {
  if (!rows.length) throw new Error(`[logic-sdk] workflow ${operation} did not affect its locked row.`);
}

export function workflowStore(sql: SqlDatabase, { statements, lease, backoff }: WorkflowCapability): WorkflowStore {
  const query = async <Row>(tx: unknown, text: string, params: unknown[]): Promise<Row[]> =>
    (await sql.query(tx, text, params)) as Row[];

  const one = async <Row>(tx: unknown, text: string, params: unknown[]) => (await query<Row>(tx, text, params))[0];
  const lock = (tx: unknown, key: RunKey) => one<RunRow>(tx, statements.lockRun, keyOf(key));
  const lockOwned = (tx: unknown, run: OwnedRun) => one(tx, statements.lockOwnedRun, receiptOf(run));
  const getStep = (tx: unknown, key: RunKey, step: string) =>
    one<StepRow>(tx, statements.getStep, [...keyOf(key), step]);

  const inFlight = async (tx: unknown, key: RunKey) =>
    (await one<{ step: string }>(tx, statements.inFlight, keyOf(key)))?.step;

  const lockDue = (tx: unknown, cutoff: Timestamp) => one<RunRow>(tx, statements.lockDueRun, [cutoff]);
  const nowOf = async (tx: unknown, clock: WorkflowClock) =>
    (await one<{ now: Timestamp }>(tx, statements.clock, [clock()]))!.now;

  const timeFacts = async (tx: unknown, row: RunRow, now: Timestamp) => {
    const facts = (await one<{ due: boolean | null; before_deadline: boolean | null }>(tx, statements.clockFacts, [
      now,
      row.available_at,
      row.deadline,
    ]))!;

    return { due: Boolean(facts.due), beforeDeadline: Boolean(facts.before_deadline) };
  };

  const later = async (tx: unknown, now: Timestamp, delay: number) =>
    (await one<{ at: Timestamp | null }>(tx, statements.addDelay, [now, String(Math.ceil(delay))]))!.at;

  const hasRoom = async (tx: unknown, key: RunKey) =>
    Number((await one<{ count: string | number }>(tx, statements.countSteps, keyOf(key)))!.count) < 1_000;

  const settlementFacts = (settlement?: Settlement, unresolvedStep?: string) => ({
    misuse: Boolean(settlement?.misuse),
    unresolvedStep: unresolvedStep !== undefined,
  });

  const failureOf = (
    decision: "failMisuse" | "failUnknownOutcome",
    settlement?: Settlement,
    unresolvedStep?: string,
  ): WorkflowFailure =>
    decision === "failMisuse"
      ? {
          reason: "misuse",
          message: settlement?.misuseMessage ?? "Await each durable call before you call another step or return.",
        }
      : {
          reason: "unknownOutcome",
          message: `The outcome of step ${unresolvedStep} is unknown. Check the provider before you retry.`,
          step: unresolvedStep!,
        };

  async function failAt(tx: unknown, run: OwnedRun, failure: WorkflowFailure, now: Timestamp): Promise<FailedRun> {
    requireRow(
      await query(tx, statements.failAt, [encodeWorkflowValue(failure, "workflow failure"), now, ...receiptOf(run)]),
      "failure",
    );

    return { outcome: "failed", failure };
  }

  async function fail(
    tx: unknown,
    run: OwnedRun,
    failure: WorkflowFailure,
    clock: WorkflowClock,
  ): Promise<true | Lost> {
    if (!(await lockOwned(tx, run))) return "lost";
    return failOwned(tx, run, failure, clock);
  }

  async function failOwned(
    tx: unknown,
    run: OwnedRun,
    failure: WorkflowFailure,
    clock: WorkflowClock,
  ): Promise<true | Lost> {
    return (await one(tx, statements.fail, [
      ...receiptOf(run),
      encodeWorkflowValue(failure, "workflow failure"),
      clock(),
    ]))
      ? true
      : "lost";
  }

  const limitFailure: WorkflowFailure = {
    reason: "limit",
    message: "The run reached 1,000 steps. Split the work into separate runs.",
  };

  async function insertStep(tx: unknown, key: RunKey, step: StepRow, now: Timestamp, receipt: string | null) {
    const terminal = step.status === "done" || step.status === "error";
    const rows = await query(tx, statements.insertStep, [
      ...keyOf(key),
      step.step,
      step.kind,
      step.fn,
      step.wait,
      step.input_hash,
      step.status,
      step.attempts,
      step.max_attempts,
      step.result,
      step.error,
      step.step_id,
      now,
      terminal ? now : null,
      receipt,
      step.reservation_receipt,
    ]);

    requireRow(rows, "journal insertion");
  }

  async function updateStep(
    tx: unknown,
    key: RunKey,
    previous: StepRow,
    outcome: StepOutcomeRow,
    now: Timestamp,
    receipt: string | null,
  ) {
    const terminal = outcome.status === "done" || outcome.status === "error";
    const rows = await query(tx, statements.updateStep, [
      outcome.status,
      outcome.attempts,
      outcome.result,
      outcome.error,
      terminal ? now : null,
      ...keyOf(key),
      previous.step,
      previous.kind,
      previous.status,
      previous.attempts,
      receipt,
      outcome.reservation_receipt ?? null,
    ]);

    requireRow(rows, "journal update");
  }

  async function answerWait(tx: unknown, key: RunKey, entry: StepRow, value: string, now: Timestamp) {
    await updateStep(tx, key, entry, { status: "done", attempts: 0, result: value, error: null }, now, null);
  }

  const timerEntry = (
    step: string,
    kind: "sleep" | "wait",
    wait: string | null,
    status: "done" | "open",
    result: string | null,
  ): StepRow => ({
    step,
    kind,
    fn: null,
    wait,
    input_hash: null,
    status,
    attempts: 0,
    max_attempts: 0,
    result,
    error: null,
    step_id: null,
    reservation_receipt: null,
  });

  async function park(
    tx: unknown,
    run: OwnedRun,
    step: string,
    timer:
      | { kind: "sleep"; time: { delay: number; at?: never } | { at: Date; delay?: never } }
      | { kind: "wait"; wait: string; timeout: number | undefined },
    clock: WorkflowClock,
    settlement?: Settlement,
  ): Promise<"parked" | Lost | Rejected | FailedRun | { value: object }> {
    if (!(await lockOwned(tx, run))) return "lost";
    const unresolvedStep = await inFlight(tx, run);
    const entry = await getStep(tx, run, step);
    const registration = decideStep(entry?.kind ?? timer.kind, entry?.status ?? "absent", "registerTimer", {
      hasRoom: Boolean(entry) || (await hasRoom(tx, run)),
    });

    const eligible = registration !== "rejected";
    const inbox =
      timer.kind === "wait" && registration === "registerWait"
        ? await one<{ seq: number; value: string }>(tx, statements.oldestInbox, [...keyOf(run), timer.wait])
        : undefined;

    const now = await nowOf(tx, clock);
    const facts = { ...settlementFacts(settlement, unresolvedStep), eligible };
    const decision =
      timer.kind === "sleep"
        ? decideSettlement("parkSleep", facts)
        : decideSettlement("parkWait", { ...facts, matchingInbox: Boolean(inbox) });

    switch (decision) {
      case "failMisuse":
      case "failUnknownOutcome":
        return failAt(tx, run, failureOf(decision, settlement, unresolvedStep), now);
      case "rejected":
        return "rejected";
    }

    if (registration === "limit") return failAt(tx, run, limitFailure, now);
    if (timer.kind === "sleep") {
      let at: Timestamp | null;
      if (timer.time.at !== undefined) {
        const requested = timer.time.at.getTime();
        at = (await one<{ at: Timestamp }>(tx, statements.sleepAt, [now, requested]))!.at;
      } else at = await later(tx, now, timer.time.delay);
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
    requireRow(
      await query(tx, statements.parkWait, [
        timer.wait,
        step,
        deadline,
        Number(timer.timeout !== undefined),
        ...receiptOf(run),
      ]),
      "wait registration",
    );

    return "parked";
  }

  async function settleStep(
    tx: unknown,
    run: OwnedRun,
    step: SettlingStep,
    outcome: StepOutcome,
    clock: WorkflowClock,
    retryable: boolean,
    settlement: Settlement,
  ): Promise<Recorded> {
    if (!(await lockOwned(tx, run))) return "lost";
    const entry = await getStep(tx, run, step.step);
    if (!entry) return "rejected";
    const attempts = entry.attempts;
    const retry = retryable && attempts < entry.max_attempts;
    const expected =
      matches(entry, step) && entry.reservation_receipt === run.receipt && step.reservationAttempt === attempts;

    const finalOperation = "error" in outcome ? "terminalError" : "success";
    const journalOperation = retry ? "backoff" : finalOperation;
    const status = decideStep(entry.kind, entry.status, journalOperation, { expected });
    if (status === "rejected") return "rejected";
    const now = await nowOf(tx, clock);

    const result: StepOutcomeRow = {
      attempts,
      status,
      result: status === "done" ? encodeWorkflowValue(outcome.result, "workflow step result") : null,
      error: status === "done" ? null : encodeWorkflowValue(outcome.error, "workflow step error"),
    };

    await updateStep(tx, run, entry, result, now, run.receipt);

    if (settlement.misuse) return failAt(tx, run, failureOf("failMisuse", settlement), now);
    if (retry) {
      requireRow(
        await query(tx, statements.parkSleep, [await later(tx, now, backoff(attempts)), ...receiptOf(run)]),
        "backoff",
      );

      return "backedOff";
    }

    return true;
  }

  async function claimLocked(tx: unknown, row: RunRow, clock: WorkflowClock): Promise<OwnedRun | false> {
    const target = { workflow: row.workflow, runId: row.run_id };
    const now = await nowOf(tx, clock);
    const facts = await timeFacts(tx, row, now);
    let wait: "none" | "expired" | "open" = "open";
    if (row.wait_step === null) wait = "none";
    else if (row.deadline !== null && !facts.beforeDeadline) wait = "expired";
    const decision = decideRun(row.status, "claim", {
      scheduled: row.available_at !== null,
      due: facts.due,
      wait,
    });

    if (!decision) return false;
    const receipt = crypto.randomUUID();
    if (!(await one(tx, statements.claim, [receipt, now, await later(tx, now, lease), ...keyOf(target)]))) return false;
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
      const row = await one<Pick<RunRow, "input" | "scope" | "depth" | "created_at">>(
        tx,
        statements.loadReplay,
        receiptOf(run),
      );

      if (!row) return "lost";
      const journal = await query<StepRow>(tx, statements.listSteps, keyOf(run));
      return {
        input: decodeWorkflowValue(row.input),
        scope: decodeWorkflowValue(row.scope) as object,
        depth: row.depth,
        createdAt: iso(row.created_at),
        journal: journal.map(journalView),
      };
    },

    async start(tx, key, args, clock) {
      const { input, scope } = args;
      for (;;) {
        const inserted = await one(tx, statements.insertRun, [...keyOf(key), input, scope, args.depth, clock()]);
        if (inserted) return { runId: key.runId, existing: false };
        // Prune can win after a conflict and before this read finds the row.
        const row = await lock(tx, key);
        if (!row) continue;
        const storedInput = row.input === null ? null : canonical(JSON.parse(row.input));
        if (decideStart(storedInput === input) === "differentInput") {
          throw new AppError("rejected", `${key.workflow}.differentInput`, undefined, {
            message: "This run ID has different input. Use the original input or a new run ID.",
          });
        }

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
        case "finished":
          return "finished";
      }
    },

    sampleClock: nowOf,
    lockDue,
    claimLocked,
    async claim(tx, key, clock) {
      const row = await lock(tx, key);
      return row ? claimLocked(tx, row, clock) : false;
    },

    async defer(tx, run, clock, delay = lease) {
      if (!(await lockOwned(tx, run))) return false;
      const now = await nowOf(tx, clock);
      return Boolean(await one(tx, statements.parkSleep, [await later(tx, now, delay), ...receiptOf(run)]));
    },

    async extend(tx, run, clock) {
      const row = await one<{ extended: boolean | number }>(tx, statements.extend, [
        clock(),
        Math.ceil(lease),
        ...receiptOf(run),
      ]);

      return row ? Boolean(row.extended) : "lost";
    },

    parkSleep: (tx, run, step, time, clock, settlement) =>
      park(tx, run, step, { kind: "sleep", time }, clock, settlement) as Promise<
        "parked" | Lost | Rejected | FailedRun
      >,
    parkWait: (tx, run, step, wait, timeout, clock, settlement) =>
      park(tx, run, step, { kind: "wait", wait, timeout }, clock, settlement),

    async reserve(tx, run, step, clock, inheritedAttempt) {
      if (!(await lockOwned(tx, run))) return "lost";
      const entry = await getStep(tx, run, step.step);
      const spent = entry?.attempts ?? 0;
      if (entry?.status !== "in_flight" && (await inFlight(tx, run)) !== undefined) return "rejected";
      const decision = decideStep(entry?.kind ?? "fn", entry?.status ?? "absent", "reserve", {
        matches: !entry || matches(entry, step),
        hasBudget: spent < (entry?.max_attempts ?? step.maxAttempts),
        inherited: inheritedAttempt === spent && entry?.reservation_receipt !== run.receipt,
        hasRoom: Boolean(entry) || (await hasRoom(tx, run)),
      });

      if (decision === "rejected") return "rejected";
      const now = await nowOf(tx, clock);
      if (decision === "limit") return failAt(tx, run, limitFailure, now);
      const stepId = entry ? entry.step_id! : crypto.randomUUID();
      const attempt = spent + 1;
      const result = {
        status: "in_flight" as const,
        attempts: attempt,
        result: null,
        error: null,
        reservation_receipt: run.receipt,
      };

      if (decision === "admit") {
        await insertStep(
          tx,
          run,
          {
            ...result,
            step: step.step,
            kind: "fn",
            fn: step.fn,
            wait: null,
            input_hash: step.inputHash,
            max_attempts: step.maxAttempts,
            step_id: stepId,
          },
          now,
          run.receipt,
        );
      } else await updateStep(tx, run, entry!, result, now, run.receipt);
      return { stepId, attempt };
    },

    recordStep: (tx, run, step, outcome, clock, settlement) =>
      settleStep(tx, run, step, outcome, clock, false, settlement),

    recordFailure: (tx, run, step, error, retryable, clock, settlement) =>
      settleStep(tx, run, step, { error }, clock, retryable, settlement),

    async complete(tx, run, completion, clock, settlement) {
      if (!(await lockOwned(tx, run))) return "lost";
      const unresolvedStep = await inFlight(tx, run);
      let invalidOutput = completion.failure;
      let output: string | null = null;
      if (!invalidOutput) {
        try {
          output = encodeWorkflowValue(completion.output, "workflow output");
        } catch (error) {
          invalidOutput = { reason: "threw", message: (error as Error).message };
        }
      }

      const decision = decideSettlement("complete", {
        ...settlementFacts(settlement, unresolvedStep),
        validOutput: !invalidOutput,
      });

      if (decision === "complete") {
        return (await one(tx, statements.complete, [...receiptOf(run), output, clock()])) ? true : "lost";
      }

      const failure = decision === "failOutput" ? invalidOutput! : failureOf(decision, settlement, unresolvedStep);
      return (await failOwned(tx, run, failure, clock)) === "lost" ? "lost" : { outcome: "failed", failure };
    },

    fail,

    async retry(tx, key, clock) {
      const row = await lock(tx, key);
      if (!row || row.status !== "failed") return false;
      const failure = readFailure(row.error!);
      const terminalError = failure.reason === "threw" && failure.step !== undefined;
      const now = await nowOf(tx, clock);
      if (terminalError || failure.reason === "unknownOutcome") {
        const entry = await getStep(tx, key, failure.step!);
        const decision = entry && decideStep(entry.kind, entry.status, "operatorReset", { selected: true });
        if (decision !== (terminalError ? "resetError" : "resetUnresolved")) {
          throw new Error("[logic-sdk] invalid workflow run state for retry: failed");
        }

        const outcome = {
          status: terminalError ? "retry" : "in_flight",
          attempts: 0,
          error: null,
          result: null,
        } as const;

        await updateStep(tx, key, entry!, outcome, now, null);
      }

      requireRow(await query(tx, statements.retry, [now, ...keyOf(key)]), "retry");
      return true;
    },

    async cancel(tx, key, clock) {
      const row = await lock(tx, key);
      if (!row || !decideRun(row.status, "cancel", undefined)) return false;
      const now = await nowOf(tx, clock);
      requireRow(await query(tx, statements.cancel, [now, ...keyOf(key)]), "cancellation");
      await query(tx, statements.clearInbox, keyOf(key));
      return true;
    },

    async prune(tx, cutoff) {
      const candidates = await query<Pick<RunRow, "workflow" | "run_id">>(tx, statements.lockPrunable, [cutoff]);
      for (const row of candidates) {
        const key = [row.workflow, row.run_id];
        await query(tx, statements.deleteSteps, key);
        await query(tx, statements.clearInbox, key);
        requireRow(await query(tx, statements.prune, [...key, cutoff]), "prune");
      }

      return candidates.length;
    },
  };
}
