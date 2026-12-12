import { describe, expect } from "bun:test";
import type { DatabaseSync } from "node:sqlite";
import { workflowStore, type FunctionStep, type WorkflowClient, type WorkflowMutationTransaction, type WorkflowStore, type OwnedRun } from "../../src/adapters/stored-workflows.ts";
import type { WorkflowRunStatus } from "../../src/index.ts";
import { at, epoch, scope, withWorkflows, workflowTest, type WorkflowTarget } from "../support/workflows.ts";

type Source = WorkflowRunStatus | "missing";
type Env = Parameters<Parameters<typeof withWorkflows>[1]>[0];
const key = { workflow: "approvals.ask", runId: "x" };
const owner = { ...key, receipt: "receipt" };
const stale = { ...key, receipt: "old-receipt" };
const start = { input: { item: "booking" }, scope, depth: 1 };
const response = { value: "yes" };
const failure = { reason: "threw" as const, message: "failed" };
const step = { step: "commit#1", kind: "mutation", fn: "approvals.commit", inputHash: "{}", maxAttempts: 2 } satisfies FunctionStep;
const action = { ...step, step: "send#1", kind: "action" as const, fn: "approvals.send" };
const now = epoch;
const clock = () => now;

async function seed(env: Env, status: Source, options: { due?: number | null; wait?: boolean; inbox?: boolean } = {}) {
  if (status === "missing") return;
  const { query, json, param, time } = env;
  const open = options.wait ? "decision" : null;
  const due = options.due === undefined ? now : options.due;
  const terminal = status === "done" || status === "failed" || status === "cancelled";
  const columns = [param(1), param(2), param(3), json(4), json(5), json(6), json(7), param(8), param(9), param(10),
    time(11), time(12), param(13), time(14), time(15), time(16)];
  await query(
    `insert into logic_workflow_runs (workflow,run_id,status,input,output,error,scope,depth,waiting_for,wait_step,deadline,available_at,receipt,claimed_at,created_at,finished_at)
     values (${columns.join(", ")})`,
    [key.workflow, key.runId, status, JSON.stringify(start.input), status === "done" ? "false" : null,
      status === "failed" ? JSON.stringify(failure) : null, JSON.stringify(scope), 1, open, open && "decision#1",
      open ? due : null, terminal ? null : due, status === "running" ? owner.receipt : null,
      status === "running" ? now - 300_000 : null, now - 300_000, terminal ? now : null],
  );
  if (open)
    await query(
      `insert into logic_workflow_steps (workflow,run_id,step,kind,wait,status,attempts,max_attempts,created_at)
       values (${param(1)},${param(2)},'decision#1','wait','decision','open',0,0,${time(3)})`,
      [key.workflow, key.runId, now - 1000],
    );
  if (options.inbox)
    await query(
      `insert into logic_workflow_inbox (workflow,run_id,seq,wait,value) values (${param(1)},${param(2)},1,'decision',${json(3)})`,
      [key.workflow, key.runId, JSON.stringify(response)],
    );
}

async function snapshot(env: Env) {
  const [run] = await env.query("select * from logic_workflow_runs");
  const steps = await env.query("select * from logic_workflow_steps order by step");
  const inbox = await env.query("select * from logic_workflow_inbox order by seq");
  return { run, steps, inbox };
}

function checkStatus(row: Record<string, unknown> | undefined, status: Source) {
  if (status === "missing") {
    expect(row).toBeUndefined();
    return;
  }
  expect(row?.status).toBe(status);
  if (status === "running") {
    expect(row?.receipt).toBeTruthy();
    expect(row?.claimed_at).not.toBeNull();
    expect(row?.available_at).not.toBeNull();
  } else {
    expect(row?.receipt).toBeNull();
    expect(row?.claimed_at).toBeNull();
  }
  if (status === "done" || status === "failed" || status === "cancelled") {
    expect(row?.finished_at).not.toBeNull();
    expect(row?.available_at).toBeNull();
  } else {
    expect(row?.finished_at).toBeNull();
  }
  if (status !== "waiting") expect(row).toMatchObject({ waiting_for: null, wait_step: null, deadline: null });
  if (status !== "failed") expect(row?.error).toBeNull();
  if (status !== "done") expect(row?.output).toBeNull();
}

type Apply = (store: WorkflowStore, tx: WorkflowClient) => Promise<unknown>;
const operations = {
  claim: (store, tx) => store.claim(tx, key, clock),
  sleep: (store, tx) => store.parkSleep(tx, owner, "sleep#1", { delay: 1 }, clock),
  wait: (store, tx) => store.parkWait(tx, owner, "decision#1", "decision", 1, clock),
  complete: (store, tx) => store.complete(tx, owner, { output: false }, clock),
  fail: (store, tx) => store.fail(tx, owner, failure, clock),
  retry: (store, tx) => store.retry(tx, key, clock),
  cancel: (store, tx) => store.cancel(tx, key, clock),
  resume: (store, tx) => store.resume(tx, key, "decision", response, clock),
  start: (store, tx) => store.start(tx, key, { ...start, input: JSON.stringify(start.input), scope: JSON.stringify(start.scope) }, clock),
  extend: (store, tx) => store.extend(tx, owner, clock),
  reserve: (store, tx) => store.reserveAction(tx, owner, action, clock),
  record: (store, tx) => store.recordStep(tx, owner, step, { result: false }, clock),
  backoff: (store, tx) => store.backoff(tx, owner, step, { name: "Error", message: "offline" }, clock),
  prune: (store, tx) => store.prune(tx, +at(1)),
} satisfies Record<string, Apply>;

const expected = {
  waiting:   ["claim", "lost", "lost", "lost", "lost", false, true, "kept", "existing", "lost", "lost", "lost", "lost", 0],
  running:   ["claim", "parked", "parked", true, true, false, true, "kept", "existing", true, "reserved", true, true, 0],
  done:      [false, "lost", "lost", "lost", "lost", false, false, "finished", "existing", "lost", "lost", "lost", "lost", 1],
  failed:    [false, "lost", "lost", "lost", "lost", true, true, "kept", "existing", "lost", "lost", "lost", "lost", 0],
  cancelled: [false, "lost", "lost", "lost", "lost", false, false, "finished", "existing", "lost", "lost", "lost", "lost", 1],
  missing:   [false, "lost", "lost", "lost", "lost", false, false, "missing", "inserted", "lost", "lost", "lost", "lost", 0],
} as const satisfies Record<Source, readonly unknown[]>;

const moves: Partial<Record<keyof typeof operations, Source>> = {
  claim: "running", sleep: "waiting", wait: "waiting", complete: "done",
  fail: "failed", retry: "waiting", cancel: "cancelled", backoff: "waiting", prune: "missing",
};

export function workflowStoreSuite(name: string, target: WorkflowTarget) {
  describe(name, () => {
    const matrixTest = (label: string, run: (env: Env, apply: (operation: Apply) => Promise<unknown>) => Promise<void>) =>
      workflowTest("3a", label, () => withWorkflows(target, async (env) => {
        const store = workflowStore(env.database, target.databaseQueue().workflows);
        await run(env, (operation) => env.database.transaction((db) => operation(store, { db })));
      }));

    for (const [source, results] of Object.entries(expected) as [Source, typeof expected[Source]][]) {
      Object.entries(operations).forEach(([operation, apply], index) => {
        const op = operation as keyof typeof operations;
        const result = results[index]!;
        matrixTest(`${source} × ${operation} returns ${result}`, async (env, run) => {
          await seed(env, source, source === "running" && op === "extend" ? { due: now + 1000 } : {});
          const before = await snapshot(env);
          const actual = await run(apply);
          const after = await snapshot(env);
          if (result === "claim") {
            expect(actual).toMatchObject(key);
            expect(after.run?.receipt).not.toBe(before.run?.receipt);
            expect(after.steps).toEqual(before.steps);
          } else if (result === "reserved") {
            expect(actual).toMatchObject({ stepId: expect.any(String) });
            expect(after.steps[0]).toMatchObject({ status: "in_flight", attempts: 1, max_attempts: 2 });
          } else if (result === "existing" || result === "inserted") {
            expect(actual).toEqual({ runId: key.runId, existing: result === "existing" });
          } else {
            expect(actual).toBe(result);
          }
          if ([false, "lost", "finished", "missing", "existing", 0].includes(result)) {
            expect(after).toEqual(before);
            return;
          }
          checkStatus(after.run, result === "inserted" ? "waiting" : result === "kept" ? source : moves[op] ?? source);
          if (result === "kept") {
            expect(after.run).toEqual(before.run);
            expect(after.inbox).toHaveLength(1);
            expect(after.inbox[0]).toMatchObject({ wait: "decision", seq: 1 });
          }
          if (op === "wait" || op === "sleep") {
            expect(after.steps).toHaveLength(1);
            expect(after.steps[0]?.status).toBe(op === "wait" ? "open" : "done");
            expect(after.run?.waiting_for).toBe(op === "wait" ? "decision" : null);
            if (op === "wait") expect(after.run?.deadline).toEqual(after.run?.available_at);
          }
          if (op === "record" || op === "backoff")
            expect(after.steps[0]).toMatchObject({ step: step.step, status: op === "record" ? "done" : "retry" });
        });
      });
    }

    for (const ms of [null, now + 1]) {
      matrixTest(ms === null ? "untimed open wait cannot be claimed" : "a future timed wait cannot be claimed early", async (env, run) => {
        await seed(env, "waiting", { due: ms, wait: true });
        const before = await snapshot(env);
        expect(await run(operations.claim)).toBe(false);
        expect(await snapshot(env)).toEqual(before);
      });
    }

    matrixTest("claim commits the expired wait's JSON null with the new receipt", async (env, run) => {
      await seed(env, "waiting", { wait: true });
      const claim = await run(operations.claim);
      const after = await snapshot(env);
      expect(claim).toMatchObject({ receipt: after.run?.receipt });
      expect(after.run).toMatchObject({ status: "running", waiting_for: null, wait_step: null, deadline: null });
      expect(after.steps[0]).toMatchObject({ status: "done", step: "decision#1" });
      const written = await env.query(`select result is not null as present, cast(result as text) as encoded from logic_workflow_steps`);
      expect(Boolean(written[0]?.present)).toBe(true);
      expect(written[0]?.encoded).toBe("null");
    });

    matrixTest("an unexpired running lease bars takeover", async (env, run) => {
      await seed(env, "running", { due: now + 1 });
      const before = await snapshot(env);
      expect(await run(operations.claim)).toBe(false);
      expect(await snapshot(env)).toEqual(before);
    });

    for (const [label, due, wait, result] of [
      ["untimed", null, "decision", "resumed"], ["strictly early", now + 1, "decision", "resumed"],
      ["equal", now, "decision", "kept"], ["late", now - 1, "decision", "kept"], ["unmatched", now + 1, "other", "kept"],
    ] as const) {
      matrixTest(`classifies ${label} resume under the run lock`, async (env, run) => {
        await seed(env, "waiting", { wait: true, due });
        const before = await snapshot(env);
        expect(await run((store, tx) => store.resume(tx, key, wait, response, clock))).toBe(result);
        const after = await snapshot(env);
        if (result === "resumed") {
          expect(after.run).toMatchObject({ waiting_for: null, wait_step: null, deadline: null });
          expect(after.steps[0]?.status).toBe("done");
          expect(after.inbox).toEqual([]);
        } else {
          expect(after.run).toEqual(before.run);
          expect(after.steps).toEqual(before.steps);
          expect(after.inbox[0]?.wait).toBe(wait);
        }
      });
    }

    matrixTest("matching inbox wins over a zero timeout and retains ownership", async (env, run) => {
      await seed(env, "running", { inbox: true });
      const before = await snapshot(env);
      expect(await run((store, tx) => store.parkWait(tx, owner, "decision#1", "decision", 0, clock))).toEqual({ value: response });
      const after = await snapshot(env);
      expect(after.run).toEqual(before.run);
      expect(after.steps[0]?.status).toBe("done");
      expect(after.inbox).toEqual([]);
    });

    matrixTest("conflicting raw input leaves the existing run unchanged", async (env, run) => {
      await seed(env, "waiting");
      const before = await snapshot(env);
      await expect(run((store, tx) => store.start(tx, key, { ...start, scope: JSON.stringify(start.scope), input: JSON.stringify("changed") }, clock)))
        .rejects.toMatchObject({ code: "approvals.ask.differentInput", kind: "rejected" });
      expect(await snapshot(env)).toEqual(before);
    });

    matrixTest("a 2.007 second wait treats its exact millisecond deadline as expired", async (env, run) => {
      await seed(env, "running");
      expect(await run((store, tx) => store.parkWait(tx, owner, "decision#1", "decision", 2.007, clock))).toBe("parked");
      expect(await run((store, tx) => store.get(tx, key))).toMatchObject({ deadline: at(2.007).toISOString() });
      expect(await run((store, tx) => store.resume(tx, key, "decision", response, () => now + 2007))).toBe("kept");
    });

    if (target.dialect === "sqlite") {
      matrixTest("cancel and prune work with SQLite readers that require result columns", async (env) => {
        await seed(env, "waiting", { wait: true, inbox: true });
        const sql = {
          ...env.database,
          query: (client: unknown, text: string, params: unknown[]) => {
            const raw = (client as { $client: DatabaseSync }).$client;
            if (!raw.prepare(text).columns().length) throw new Error("This statement does not return data");
            return env.database.query(client, text, params);
          },
        };
        const store = workflowStore(sql, target.databaseQueue().workflows);
        await sql.transaction(async (db) => {
          expect(await store.cancel({ db }, key, clock)).toBe(true);
          expect(await store.prune({ db }, +at(1))).toBe(1);
        });
        expect(await snapshot(env)).toEqual({ run: undefined, inbox: [], steps: [] });
      });
    }

    matrixTest("the prune cutoff is strict", async (env, run) => {
      await seed(env, "done");
      const before = await snapshot(env);
      expect(await run((store, tx) => store.prune(tx, +at(0)))).toBe(0);
      expect(await snapshot(env)).toEqual(before);
    });

    matrixTest("an owning step can self-cancel and a second cancel returns false", async (env, run) => {
      await seed(env, "running", { inbox: true });
      expect(await run(async (store, client) => {
        const tx: WorkflowMutationTransaction = { ...client, owner, step: step.step };
        const cancelled = await store.cancelOwnRun(tx, clock);
        if (!cancelled || cancelled === "lost") throw new Error("self-cancellation did not record authorization");
        return [
          cancelled === tx,
          await store.recordSelfCancelledStep(cancelled, step, "settled", clock),
          await store.cancelOwnRun(tx, clock),
        ];
      })).toEqual([true, true, false]);
      const after = await snapshot(env);
      checkStatus(after.run, "cancelled");
      expect(after.inbox).toEqual([]);
      expect(after.steps).toHaveLength(1);
      expect(after.steps[0]).toMatchObject({ step: step.step, status: "done" });
    });

    const staleWrites: Record<string, Apply> = {
      extend: (store, tx) => store.extend(tx, stale, clock),
      reserve: (store, tx) => store.reserveAction(tx, stale, action, clock),
      record: (store, tx) => store.recordStep(tx, stale, step, { result: false }, clock),
      backoff: (store, tx) => store.backoff(tx, stale, step, { name: "Error", message: "offline" }, clock),
      complete: (store, tx) => store.complete(tx, stale, { output: false }, clock),
      fail: (store, tx) => store.fail(tx, stale, failure, clock),
      sleep: (store, tx) => store.parkSleep(tx, stale, "sleep#1", { delay: 1 }, clock),
      wait: (store, tx) => store.parkWait(tx, stale, "decision#1", "decision", 1, clock),
    };
    for (const [write, apply] of Object.entries(staleWrites)) {
      matrixTest(`new ownership fences stale ${write}`, async (env, run) => {
        await seed(env, "running", { inbox: true });
        const before = await snapshot(env);
        expect(await run(apply)).toBe("lost");
        expect(await snapshot(env)).toEqual(before);
      });
    }

    for (const source of Object.keys(expected) as Source[]) {
      matrixTest(`stale self-cancellation cannot change a ${source} run`, async (env, run) => {
        await seed(env, source);
        const before = await snapshot(env);
        expect(await run((store, client) => store.cancelOwnRun({ ...client, owner: stale, step: step.step }, clock))).toBe("lost");
        expect(await snapshot(env)).toEqual(before);
      });
    }

    matrixTest("a takeover cannot settle another receipt's reservation or dispatch unrelated work", async (env, run) => {
      await seed(env, "running");
      const once = { ...action, maxAttempts: 1 };
      expect(await run((store, tx) => store.reserveAction(tx, owner, once, clock))).toMatchObject({ stepId: expect.any(String) });
      const next = await run(operations.claim) as OwnedRun;
      const before = await snapshot(env);
      expect(next.receipt).not.toBe(owner.receipt);
      expect(await run((store, tx) => store.recordStep(tx, next, { ...once, reservationAttempt: 1 }, { result: "forged" }, clock))).toBe("rejected");
      const claimedState = { misuse: false, unresolvedAction: action.step };
      expect(await run((store, tx) => store.recordStep(tx, next, step, { result: "unrelated" }, clock, claimedState))).toBe("rejected");
      expect(await run((store, tx) => store.reserveAction(tx, next, { ...action, step: "other#1" }, clock))).toBe("rejected");
      expect(await run((store, tx) => store.reserveAction(tx, next, once, clock, 1))).toBe("rejected");
      expect(await snapshot(env)).toEqual(before);
    });

    matrixTest("an unresolved action with remaining budget keeps its key but rejects changed identity", async (env, run) => {
      await seed(env, "running");
      const first = await run((store, tx) => store.reserveAction(tx, owner, action, clock)) as { stepId: string; attempt: number };
      expect(await run((store, tx) => store.reserveAction(tx, owner, action, clock, first.attempt))).toBe("rejected");
      const next = await run(operations.claim) as OwnedRun;
      const before = await snapshot(env);
      expect(await run((store, tx) => store.reserveAction(tx, next, { ...action, inputHash: "changed" }, clock, first.attempt))).toBe("rejected");
      expect(await snapshot(env)).toEqual(before);
      expect(await run((store, tx) =>
        store.reserveAction(tx, next, { ...action, inputHash: "changed", unstableInput: true }, clock, first.attempt),
      )).toEqual({ stepId: first.stepId, attempt: 2 });
      expect((await snapshot(env)).steps[0]).toMatchObject({ status: "in_flight", attempts: 2, input_hash: action.inputHash });
      expect(await run((store, tx) => store.recordStep(tx, next, { ...action, reservationAttempt: 2 }, { result: "real" }, clock))).toBe(true);
    });

    matrixTest("the last admitted try can settle only once and only under its reservation", async (env, run) => {
      await seed(env, "running");
      const once = { ...action, maxAttempts: 1 };
      expect(await run((store, tx) => store.reserveAction(tx, owner, once, clock)))
        .toMatchObject({ stepId: expect.any(String), attempt: 1 });
      const before = await snapshot(env);
      const settle = (reservationAttempt: number): Apply => (store, tx) =>
        store.recordStep(tx, owner, { ...once, reservationAttempt }, { result: "known" }, clock);
      expect(await run(settle(0))).toBe("rejected");
      expect(await snapshot(env)).toEqual(before);
      expect(await run(settle(1))).toBe(true);
      const recorded = await snapshot(env);
      expect(recorded.steps).toEqual([expect.objectContaining({ status: "done", attempts: 1, max_attempts: 1 })]);
      expect(await run(settle(1))).toBe("rejected");
      expect(await snapshot(env)).toEqual(recorded);
    });

    for (const park of ["sleep", "wait"] as const) {
      matrixTest(`misuse replaces a pending ${park} without registering a timer or consuming the inbox`, async (env, run) => {
        await seed(env, "running", { inbox: true });
        const before = await snapshot(env);
        const misuse = { misuse: true };
        const result = await run((store, tx) => park === "sleep"
          ? store.parkSleep(tx, owner, "sleep#1", { delay: 1 }, clock, misuse)
          : store.parkWait(tx, owner, "decision#1", "decision", 0, clock, misuse));
        expect(result).toMatchObject({ outcome: "failed", failure: { reason: "misuse" } });
        const after = await snapshot(env);
        checkStatus(after.run, "failed");
        expect(after.inbox).toEqual(before.inbox);
        expect(after.steps).toEqual(before.steps);
      });
    }

    matrixTest("misuse preserves a known retryable outcome without backoff or a budget reset", async (env, run) => {
      await seed(env, "running");
      const result = await run((store, tx) =>
        store.backoff(tx, owner, step, { name: "Error", message: "offline" }, clock, { misuse: true }));
      expect(result).toMatchObject({ outcome: "failed", failure: { reason: "misuse" } });
      const failed = await snapshot(env);
      checkStatus(failed.run, "failed");
      expect(failed.steps).toEqual([expect.objectContaining({ status: "retry", attempts: 1, max_attempts: 2 })]);
      expect(await run(operations.retry)).toBe(true);
      expect((await snapshot(env)).steps).toEqual(failed.steps);
    });

    matrixTest("an unencodable output fails the run without a step retry target", async (env, run) => {
      await seed(env, "running");
      await run(operations.record);
      const before = await snapshot(env);
      expect(await run((store, tx) => store.complete(tx, owner, { output: { value: new Date(now) } }, clock))).toEqual({
        outcome: "failed", failure: { reason: "threw", message: expect.stringMatching(/output.*value.*Date/) },
      });
      const after = await snapshot(env);
      checkStatus(after.run, "failed");
      expect(after.steps).toEqual(before.steps);
    });

    for (const kind of ["terminalError", "unresolvedAction"] as const) {
      matrixTest(`retry resets only the responsible ${kind} entry`, async (env, run) => {
        await seed(env, "running", { inbox: true });
        const caught = { ...step, step: "caught#1" };
        const error = { name: "Error", message: "offline" };
        await run(operations.record);
        await run((store, tx) => store.recordStep(tx, owner, caught, { error }, clock));
        const target = kind === "terminalError" ? { ...step, step: "uncaught#1" } : action;
        if (kind === "terminalError") {
          await run((store, tx) => store.recordStep(tx, owner, { ...step, step: target.step }, { error }, clock));
        } else {
          await run(operations.reserve);
        }
        const reason = kind === "terminalError" ? "threw" : "unknownOutcome";
        await run((store, tx) => store.fail(tx, owner, { reason, message: "failed", step: target.step }, clock));
        const before = await snapshot(env);
        expect(await run(operations.retry)).toBe(true);
        const after = await snapshot(env);
        checkStatus(after.run, "waiting");
        expect(after.steps).toEqual(before.steps.map((entry) => entry.step === target.step ? {
          ...entry, attempts: 0, error: null, finished_at: null, reservation_receipt: null,
          status: kind === "terminalError" ? "retry" : "in_flight",
        } : entry));
        expect(after.inbox).toEqual(before.inbox);
      });
    }

    matrixTest("backoff cannot spend a try after the budget is exhausted", async (env, run) => {
      await seed(env, "running");
      const before = await snapshot(env);
      expect(await run((store, tx) => store.backoff(tx, owner, { ...step, maxAttempts: 1 }, { message: "offline" }, clock))).toBe("rejected");
      expect(await snapshot(env)).toEqual(before);
    });

    matrixTest("eligible prune deletes the run, settled journal and outstanding inbox together", async (env, run) => {
      await seed(env, "running", { inbox: true });
      await run(operations.record);
      await run(operations.complete);
      expect(await run(operations.prune)).toBe(1);
      expect(await snapshot(env)).toEqual({ run: undefined, steps: [], inbox: [] });
    });

    matrixTest("duplicate step settlement cannot replace the committed result", async (env, run) => {
      await seed(env, "running");
      expect(await run(operations.record)).toBe(true);
      const before = await snapshot(env);
      expect(await run((store, tx) => store.recordStep(tx, owner, step, { result: true }, clock))).toBe("rejected");
      expect(await snapshot(env)).toEqual(before);
    });

    matrixTest("lease renewal stops at the fifteen-minute cap", async (env, run) => {
      await seed(env, "running");
      const before = await snapshot(env);
      expect(await run((store, tx) => store.extend(tx, owner, () => now + 900_000))).toBe(false);
      expect(await snapshot(env)).toEqual(before);
    });
  });
}
