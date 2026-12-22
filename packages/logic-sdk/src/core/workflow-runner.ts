import type {
  OwnedRun,
  WorkflowClock,
  WorkflowStore,
  SettlingStep,
  JournalEntry,
} from "../adapters/stored-workflows.ts";
import { AppError, type ErrorKind } from "./errors.ts";
import type { Fn, RegisteredError, Schema, SqlDatabase, WorkflowCtx, WorkflowDef, WorkflowFailure } from "./types.ts";
import { decodeWorkflowValue, encodeWorkflowValue } from "./workflow-values.ts";
import { decideStep, type StepKind } from "./workflows.ts";

const endWorkflowTurn = Symbol("end workflow turn");

// A turn starts no new `ctx.step` after this, so the step it starts keeps its lease before the 15-minute extension cap.
const TURN_BUDGET = 10 * 60 * 1000;

interface TurnDeps {
  sql: SqlDatabase;
  store: WorkflowStore;
  clock: WorkflowClock;
  lease: number;
  definition: WorkflowDef;
  errors: readonly RegisteredError[];
  error: WorkflowCtx["error"];
  idOf(fn: Fn): string;
  load(scope: object): object | null | Promise<object | null>;
  parse(schema: Schema, value: unknown, what: string): Promise<unknown>;
  invoke(
    fn: Fn,
    input: unknown,
    scope: object,
    depth: number,
    options: { signal: AbortSignal; stepId: string },
  ): Promise<unknown>;
}

type RecordedError =
  | { name: string; message: string }
  | { app: { kind: ErrorKind; code: string; message: string; details?: unknown } };
type StepResult = { value: unknown } | { error: Error };

/** Postgres stores no NUL and no half of a character: an error it can't record would make its step run forever. */
const clean = <T>(value: T): T =>
  JSON.parse(
    JSON.stringify(value).replace(/\\(u0000|ud[89a-f]..|.)/g, (escaped, code) =>
      code.length > 1 ? "\ufffd" : escaped,
    ),
  );

const diagnostic = (error: unknown) => clean(error instanceof Error ? error.message : String(error));
const durableCopy = (value: unknown, what: string) => decodeWorkflowValue(encodeWorkflowValue(value, what));

function normalizeError(error: unknown): RecordedError {
  if (error instanceof AppError) {
    const { kind, code, message, details } = error;
    return clean({
      app: {
        kind,
        code,
        message,
        ...(details === undefined ? {} : { details: durableCopy(details, "workflow error details") }),
      },
    });
  }

  return clean({ name: error instanceof Error ? error.name : "Error", message: diagnostic(error) });
}

function rebuildError(error: RecordedError, definitions: readonly RegisteredError[]): Error {
  if ("app" in error) {
    const { kind, code, message, details } = error.app;
    return new AppError(kind, code, details, {
      message,
      definition: definitions.find((entry) => entry.id === code)?.error,
    });
  }

  return Object.assign(new Error(error.message), { name: error.name });
}

/** The transaction that installed the receipt has committed before the handler can run. */
export async function runWorkflowTurn(run: OwnedRun, deps: TurnDeps): Promise<WorkflowFailure | undefined> {
  const { sql, store, clock, definition } = deps;
  const started = clock() ?? Date.now();
  const controller = new AbortController();
  const stopped = Promise.withResolvers<never>();
  stopped.promise.catch(() => {});
  const observe = <T>(work: () => T | Promise<T>) =>
    Promise.race([
      Promise.resolve()
        .then(work)
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        ),
      stopped.promise,
    ]);

  // Parking ends the turn without resolving the handler's call or unwinding its finally blocks.
  const suspended = new Promise<never>(() => {});
  let outstanding: { step: string; work: Promise<StepResult> } | undefined;
  let closed = false;
  let failure: WorkflowFailure | undefined;
  const settlement: { misuse: boolean; misuseMessage?: string } = { misuse: false };
  const noteMisuse = (message: string) => {
    settlement.misuse = true;
    settlement.misuseMessage ??= message;
  };

  let extending: Promise<void> | undefined;
  let publishing: Promise<unknown> | undefined;
  const stopAfterPublishing = async (reason: unknown) => {
    // A committed release can precede the writer's acknowledgement.
    try {
      await publishing;
      stopped.reject(failure ? endWorkflowTurn : reason);
    } catch (error) {
      stopped.reject(error);
    }
  };

  const timer = setInterval(() => {
    if (extending) return;
    extending = sql
      .transaction((client) => store.extend(client, run, clock))
      .then(
        (result) => {
          if (result === "lost") return stopAfterPublishing(endWorkflowTurn);
        },
        (error) => {
          clearInterval(timer);
          return stopAfterPublishing(error);
        },
      )
      .finally(() => {
        extending = undefined;
      });
  }, deps.lease / 3);

  async function publish<T>(write: () => Promise<T>): Promise<T> {
    const pending = write();
    publishing = pending;
    try {
      return await pending;
    } finally {
      publishing = undefined;
    }
  }

  const fail = async (because: WorkflowFailure) => {
    await publish(async () => {
      if ((await sql.transaction((client) => store.fail(client, run, because, clock))) === true) failure = because;
    });

    throw endWorkflowTurn;
  };

  const applied = <T>(outcome: T | "lost" | "rejected" | { outcome: "failed"; failure: WorkflowFailure }): T => {
    if (outcome === "lost") throw endWorkflowTurn;
    if (outcome === "rejected") throw new Error("[logic-sdk] workflow journal changed before its transition.");
    if (typeof outcome === "object" && outcome !== null && "outcome" in outcome) {
      failure = outcome.failure;
      throw endWorkflowTurn;
    }

    return outcome;
  };

  const applyWrite = <T>(
    write: () => Promise<T | "lost" | "rejected" | { outcome: "failed"; failure: WorkflowFailure }>,
  ) => publish(async () => applied(await write()));

  const complete = (completion: Parameters<WorkflowStore["complete"]>[2]) =>
    applyWrite(() => sql.transaction((client) => store.complete(client, run, completion, clock, settlement)));

  async function settleSchedule<T>(write: (client: unknown) => Promise<T>, scheduled: (outcome: T) => boolean) {
    const rollbackSchedule = Symbol("rollback workflow schedule");
    try {
      return await sql.transaction(async (client) => {
        if (closed) throw endWorkflowTurn;
        const outcome = await write(client);
        // The handler can detach while the SQL is in flight. Check again before committing its schedule.
        if (settlement.misuse && scheduled(outcome)) {
          throw rollbackSchedule;
        }

        return outcome;
      });
    } catch (error) {
      if (error !== rollbackSchedule) throw error;
      return sql.transaction(write);
    }
  }

  try {
    const snapshot = await sql.transaction((client) => store.loadReplay(client, run));
    if (snapshot === "lost") return;
    let inherited = snapshot.journal.find((entry) => entry.status === "in_flight");
    const unknownOutcome = (step: string) =>
      fail({
        reason: "unknownOutcome",
        step,
        message: `The outcome of step ${step} is unknown. Check the provider before you retry.`,
      });

    if (inherited && inherited.attempts >= inherited.maxAttempts) await unknownOutcome(inherited.step);

    const loaded = await observe(() => deps.load(snapshot.scope));
    if ("error" in loaded) return await fail({ reason: "scope", message: diagnostic(loaded.error) });
    if (loaded.value === null) {
      return await fail({
        reason: "scope",
        message: `[logic-sdk] jobs.scope.load returned null for ${run.workflow}. Restore the scope before you retry.`,
      });
    }

    const loadedScope = loaded.value;

    const parsed = definition.input
      ? await observe(() => deps.parse(definition.input!, snapshot.input, `${run.workflow} input`))
      : { value: undefined };

    if ("error" in parsed) return await fail({ reason: "threw", message: diagnostic(parsed.error) });
    const journal = new Map(snapshot.journal.map((entry) => [entry.step, entry]));
    let entries = journal.size;
    const occurrences = new Map<string, number>();
    const errors = new Map<Error, string>();
    const replayError = (step: string, record: RecordedError): StepResult => {
      const error = rebuildError(record, deps.errors);
      errors.set(error, step);
      return { error };
    };

    const replay = async (
      step: string,
      kind: StepKind,
      matches: (entry: JournalEntry) => boolean,
      dispatch: (entry: JournalEntry | undefined) => Promise<StepResult>,
    ): Promise<StepResult> => {
      const entry = journal.get(step);
      const decision = decideStep(entry?.kind ?? kind, entry?.status ?? "absent", "replay", {
        matches: !entry || (entry.kind === kind && matches(entry)),
        hasRoom: entries < 1_000,
        blockedByUnresolved: Boolean(inherited && inherited.step !== step),
      });

      switch (decision) {
        case "return":
          return { value: entry!.result };
        case "throw":
          return replayError(step, entry!.error as RecordedError);
        case "unknownOutcome":
          return unknownOutcome(inherited!.step);
        case "diverged":
          return fail({
            reason: "diverged",
            step,
            message: `Workflow ${run.workflow} changed the kind, target, or input for ${step}. Restore the recorded step.`,
          });
        case "limit":
          return fail({
            reason: "limit",
            step,
            message: "The run reached 1,000 steps. Split the work into separate runs.",
          });
        default: {
          const result = await dispatch(entry);
          if (!entry && (!("error" in result) || errors.has(result.error))) entries++;
          return result;
        }
      }
    };

    function admit(timer?: string): boolean {
      if (closed) return false;
      if (!outstanding) return true;
      const attempted =
        timer === undefined ? "called ctx.step" : `started ${timer}#${(occurrences.get(timer) ?? 0) + 1}`;

      noteMisuse(
        `Workflow ${run.workflow} ${attempted} while ${outstanding.step} was still open. Await each durable call.`,
      );

      return false;
    }

    const validDelay = (delay: number) => delay >= 0 && Number.isFinite(new Date(Date.now() + delay).getTime());

    function durable(base: string, perform: (step: string) => Promise<StepResult>): Promise<unknown> {
      const occurrence = (occurrences.get(base) ?? 0) + 1;
      occurrences.set(base, occurrence);
      const step = `${base}#${occurrence}`;
      const work = Promise.resolve()
        .then(() => perform(step))
        .then(async (result) => {
          if (settlement.misuse) await complete({ output: undefined });
          return result;
        });

      outstanding = { step, work };
      const result = work.then(
        (result) => {
          outstanding = undefined;
          if (settlement.misuse) return suspended;
          if ("error" in result) throw result.error;
          return result.value;
        },
        (error) => {
          outstanding = undefined;
          stopped.reject(error);
          return suspended;
        },
      );

      result.catch(() => {}); // the handler may detach the promise
      return result;
    }

    const invokeStep = async (fn: Fn, input: unknown, step: SettlingStep, stepId: string): Promise<StepResult> => {
      let known: { value: unknown } | { error: unknown };
      try {
        const value = await deps.invoke(fn, input, loadedScope, snapshot.depth, { signal: controller.signal, stepId });
        known = { value };
      } catch (error) {
        known = { error };
      }

      if (closed) throw endWorkflowTurn;
      if ("value" in known) {
        try {
          known = { value: durableCopy(known.value, "workflow step result") };
        } catch (error) {
          known = { error };
        }
      }

      if ("value" in known) {
        const { value } = known;
        await applyWrite(() =>
          sql.transaction((client) => store.recordStep(client, run, step, { result: value }, clock, settlement)),
        );

        return { value };
      }

      let error: RecordedError;
      let retryable = !(known.error instanceof AppError) || known.error.kind === "conflict";
      try {
        error = normalizeError(known.error);
      } catch (invalid) {
        error = normalizeError(invalid);
        retryable = false;
      }

      const result = await applyWrite(() =>
        settleSchedule(
          (client) => store.recordFailure(client, run, step, error, retryable, clock, settlement),
          (outcome) => outcome === "backedOff",
        ),
      );

      if (result === "backedOff") throw endWorkflowTurn;
      return replayError(step.step, error);
    };

    const ctx: WorkflowCtx = {
      workflow: { runId: run.runId, name: run.workflow, createdAt: snapshot.createdAt },
      error: deps.error,
      step(fn: Fn, ...[raw, options]) {
        let args:
          | { name?: string; attempts?: number; unstableInput?: true; id: string; inputHash: string | null }
          | { error: unknown };

        try {
          const { step: name, attempts, unstableInput } = options ?? {};
          const id = deps.idOf(fn);
          args = { name, attempts, unstableInput, id, inputHash: encodeWorkflowValue(raw, `${id} input`) };
        } catch (error) {
          args = { error };
        }

        if (!admit()) return suspended;
        if ("error" in args) throw args.error;
        const { name, attempts = 3, unstableInput, id, inputHash } = args;
        return durable(name ?? id, async (step) => {
          return replay(
            step,
            "fn",
            (entry) => entry.fn === id && (unstableInput === true || entry.inputHash === inputHash),
            async (entry) => {
              if (!entry && (clock() ?? Date.now()) - started > TURN_BUDGET) {
                await publish(() => sql.transaction((client) => store.defer(client, run, clock, 0)));
                throw endWorkflowTurn;
              }

              const maxAttempts = entry?.maxAttempts ?? attempts;
              if (!entry && (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1)) {
                return {
                  error: new Error(`[logic-sdk] Set attempts for workflow step ${step} to a positive integer.`),
                };
              }

              const call = { step, fn: id, inputHash, unstableInput, maxAttempts };
              const input = decodeWorkflowValue(inputHash);
              const reservation = await applyWrite(() =>
                sql.transaction((client) => store.reserve(client, run, call, clock, inherited?.attempts)),
              );

              inherited = undefined;
              if (closed) throw endWorkflowTurn;
              return invokeStep(fn, input, { ...call, reservationAttempt: reservation.attempt }, reservation.stepId);
            },
          );
        }) as never;
      },
      sleep(options) {
        const base = options.step ?? "sleep";
        if (!admit(base)) return suspended;
        const { at, delay } = options;
        const time = at === undefined ? { delay: delay } : { at: new Date(at.getTime()) };
        if (time.at === undefined ? !validDelay(time.delay) : Number.isNaN(time.at.getTime())) {
          throw new Error("[logic-sdk] ctx.sleep needs an `at` date or a `delay` in milliseconds, 0 or more.");
        }

        return durable(base, (step) =>
          replay(
            step,
            "sleep",
            () => true,
            async () => {
              await applyWrite(() =>
                settleSchedule(
                  (client) => store.parkSleep(client, run, step, time, clock, settlement),
                  (outcome) => outcome === "parked",
                ),
              );

              throw endWorkflowTurn;
            },
          ),
        ) as Promise<void>;
      },
      wait(name, options) {
        const base = options?.step ?? name;
        if (!admit(base)) return suspended;
        const timeout = options?.timeout;
        if (timeout !== undefined && !validDelay(timeout)) {
          throw new Error("[logic-sdk] ctx.wait needs a `timeout` in milliseconds, 0 or more.");
        }

        return durable(base, (step) =>
          replay(
            step,
            "wait",
            (entry) => entry.wait === name,
            async () => {
              const result = await applyWrite(() =>
                settleSchedule(
                  (client) => store.parkWait(client, run, step, name, timeout, clock, settlement),
                  (outcome) => outcome === "parked" || (typeof outcome === "object" && "value" in outcome),
                ),
              );

              if (result === "parked") throw endWorkflowTurn;
              return result;
            },
          ),
        ) as never;
      },
    };

    const exit = await observe(() => definition.handler(ctx as never, parsed.value as never));
    if (outstanding) {
      noteMisuse(`Workflow ${run.workflow} exited while ${outstanding.step} was still open. Await each durable call.`);
      await Promise.race([outstanding.work, stopped.promise]);
    }

    closed = true;
    if (settlement.misuse) {
      await complete({ output: undefined });
    } else if ("error" in exit) {
      const step = exit.error instanceof Error ? errors.get(exit.error) : undefined;
      const code = exit.error instanceof AppError ? exit.error.code : undefined;
      if (inherited) await unknownOutcome(inherited.step);
      await fail({
        reason: "threw",
        message: diagnostic(exit.error),
        ...(step === undefined ? {} : { step }),
        ...(code === undefined ? {} : { code }),
      });
    } else {
      const result = definition.output
        ? await observe(() => deps.parse(definition.output!, exit.value, `${run.workflow} output`))
        : exit;

      const completion =
        "error" in result
          ? { failure: { reason: "threw" as const, message: diagnostic(result.error) } }
          : { output: result.value };

      await complete(completion);
    }
  } catch (error) {
    if (error !== endWorkflowTurn) throw error;
  } finally {
    closed = true;
    controller.abort();
    clearInterval(timer);
    await extending;
  }

  return failure;
}
