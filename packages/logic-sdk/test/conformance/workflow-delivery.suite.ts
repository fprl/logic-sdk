import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { handleQueue, handleScheduled } from "../../src/cloudflare.ts";
import { inProcess, type FailureInfo, type Job } from "../../src/index.ts";
import { work } from "../../src/node.ts";
import {
  at,
  define,
  dropSignals,
  noWork,
  payload,
  scope,
  withWorkflows,
  workflowApp,
  type WorkflowTarget,
} from "../support/workflows.ts";

const { workflow, fn, event, listener } = define;
type Env = Parameters<Parameters<typeof withWorkflows>[1]>[0];

export function workflowDeliverySuite(name: string, target: WorkflowTarget) {
  describe(name, () => {
    const both = (label: string, run: (env: Env) => Promise<void>) => test(label, () => withWorkflows(target, run));
    const check: typeof both = (...args) => {
      if (target.dialect === "sqlite") both(...args);
    };

    // https://github.com/laravel/rust-framework/blob/e67594d1f2f941b69cd873c1f20aee96cce907c7/tests/workflows.rs#L354-L379
    check("sweep recovers dropped starts and resumes and ignores quiet waits", async ({ app, jobRows }) => {
      const approval = workflow({
        waits: { decision: payload },
        async handler(ctx) {
          return ctx.wait("decision");
        },
      });

      const start = fn({
        input: z.string(),
        async handler(ctx, runId) {
          return ctx.start(approval, undefined, { runId });
        },
      });

      const resume = fn({
        async handler(ctx) {
          return ctx.resume(approval, "answer", { wait: "decision", value: { value: "approved" } });
        },
      });

      const registry = app({ approvals: { approval, start, resume } }, { adapter: target.outbox(dropSignals()) });
      await registry.as(scope).run(start, "answer");
      await registry.as(scope).run(start, "quiet");
      expect(await registry.jobs.sweep()).toEqual({ ...noWork, done: 2 });
      expect(await registry.as(scope).run(resume)).toBe("resumed");
      expect(await registry.jobs.sweep()).toEqual({ ...noWork, done: 1 });
      expect(await registry.workflows.get(approval, "answer")).toMatchObject({
        status: "done",
        output: { value: "approved" },
      });

      expect(await registry.workflows.get(approval, "quiet")).toMatchObject({
        status: "waiting",
        waitingFor: "decision",
      });

      expect(await jobRows()).toEqual([]);
      expect(await registry.jobs.sweep()).toEqual(noWork);
    });

    check(
      "database queue delivers an immediate wake from the committed run without a stored job",
      async ({ app, jobRows, effect, effects }) => {
        const write = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await effect("step", tx);
              return "done";
            }),
        });

        const wf = workflow({
          async handler(ctx) {
            return ctx.step(write);
          },
        });

        const start = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await effect("start", tx);
              return ctx.start(wf, undefined, { runId: "x", db: tx });
            }),
        });

        const registry = app({ approvals: { start, wf, write } });
        await registry.as(scope).run(start);
        expect(await registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: "done" });
        expect(await effects()).toEqual(["start", "step"]);
        expect(await jobRows()).toEqual([]);
      },
    );

    check("a workflow execution error does not stop ordinary work in the same delivery", async ({ app, jobRows }) => {
      for (const stored of [target.databaseQueue(), target.outbox(inProcess())]) {
        const order: string[] = [];
        const failures: FailureInfo[] = [];
        const wf = workflow({
          async handler() {
            throw new Error("workflow execution failed");
          },
        });

        const ordinary = fn({
          async handler() {
            order.push("ordinary");
          },
        });

        const start = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.schedule(ordinary, undefined, { delay: 0, db: tx });
              await ctx.start(wf, undefined, { db: tx });
            }),
        });

        const registry = app(
          { approvals: { wf, ordinary, start } },
          {
            adapter: { ...stored, deliver: (jobs, runner) => stored.deliver([...jobs].reverse(), runner) },
            onError(error, info) {
              order.push((error as Error).message);
              failures.push(info);
            },
          },
        );

        await registry.as(scope).run(start);
        expect(order).toEqual(["workflow execution failed", "ordinary"]);
        expect(failures).toEqual([
          expect.objectContaining({
            source: "approvals.wf",
            outcome: "failed",
            job: expect.objectContaining({ kind: "workflow" }),
          }),
        ]);

        expect(await jobRows()).toEqual([]);
      }
    });

    check(
      "each job due now goes to a local worker that takes its queue, and the request runs the rest",
      async ({ app }) => {
        const seen: string[] = [];
        const woken: number[] = [];
        const incoming = event({ payload });
        const urgent = listener({
          event: () => incoming,
          queue: "urgent",
          async handler(_ctx, { value }) {
            seen.push(value);
          },
        });

        const wf = workflow({
          async handler() {
            seen.push("workflow");
          },
        });

        const seed = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.emit(incoming, { value: "first" }, { db: tx });
              await ctx.emit(incoming, { value: "second" }, { db: tx });
              await ctx.start(wf, undefined, { db: tx });
            }),
        });

        const registry = app({ approvals: { wf, seed, incoming, urgent } }, { queues: ["urgent"] });
        const detach = registry.jobs.attach({
          queues: ["urgent"],
          wake(count) {
            woken.push(count);
          },
        });

        try {
          await registry.as(scope).run(seed);
          expect(seen).toEqual(["workflow"]);
          expect(woken).toEqual([2]);
          expect(await registry.jobs.sweep({ queues: ["urgent"] })).toEqual({ ...noWork, done: 2 });
          expect(seen.slice(1).sort()).toEqual(["first", "second"]);
        } finally {
          detach();
        }
      },
    );

    both(
      "a slot keeps the same cutoff across queue priority and both kinds of candidate",
      async ({ database, query, time }) => {
        const seen: string[] = [];
        const wf = workflow({
          async handler() {
            seen.push("run");
          },
        });

        const job = fn({
          input: z.string(),
          async handler(_ctx, label) {
            seen.push(label);
          },
        });

        const seed = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.start(wf, undefined, { db: tx });
              await ctx.schedule(job, "urgent", { delay: 1_000, queue: "urgent", db: tx });
              await ctx.schedule(job, "default", { delay: 1_000, db: tx });
            }),
        });

        const adapter = target.databaseQueue({ runIn: "worker" });
        let clock = +at(1);
        const registry = workflowApp(
          {
            ...database,
            async query(client, statement, params) {
              if (statement !== adapter.workflows.statements.clock) return database.query(client, statement, params);

              const sample = clock;
              clock = +at(3);
              return database.query(client, statement, [sample]);
            },
          },
          adapter,
          { approvals: { wf, job, seed } },
          { queues: ["urgent"] },
        );

        await registry.as(scope).run(seed);
        await query(`update logic_jobs set available_at = ${time(1)}`, [+at(2)]);
        await query(`update logic_workflow_runs set available_at = ${time(1)}`, [+at(2)]);
        const queues = ["urgent", "default"];
        expect(await registry.jobs.sweep({ queues, limit: 1 })).toEqual(noWork);
        expect(seen).toEqual([]);
        expect(await registry.jobs.sweep({ queues, limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(seen).toEqual(["urgent"]);
        expect(await registry.jobs.sweep({ queues })).toEqual({ ...noWork, done: 2 });
        expect(seen.slice(1).sort()).toEqual(["default", "run"]);
      },
    );

    check(
      "Workers queue acknowledges a signal at most once per eligible turn without stored wake rows",
      async ({ app, jobRows }) => {
        const messages: Job[] = [];
        let ran = 0;
        const wf = workflow({
          async handler() {
            return ++ran;
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const registry = app(
          { approvals: { start, wf } },
          {
            adapter: target.outbox({
              async deliver(jobs) {
                messages.push(...jobs);
              },
            }),
          },
        );

        await registry.as(scope).run(start);
        expect(messages).toEqual([
          {
            id: expect.any(String),
            kind: "workflow",
            workflow: "approvals.wf",
            runId: "x",
            queue: "default",
            attempts: 1,
          },
        ]);

        let acks = 0;
        const retry = () => {
          throw new Error("wake was retried");
        };

        const queueMessage = () => ({
          body: messages[0]!,
          attempts: 1,
          ack: () => {
            acks++;
          },
          retry,
        });

        await handleQueue(registry, { messages: [queueMessage(), queueMessage()] });
        expect(acks).toBe(2);
        expect(ran).toBe(1);
        expect(await jobRows()).toEqual([]);
        expect(await registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: 1 });
      },
    );

    // https://github.com/inngest/inngest-js/blob/ef8a82a9b52d108058e1036600226558572541eb/packages/inngest/src/components/InngestStepTools.test.ts#L812-L838
    check("Workers scheduled dispatch respects an absolute sleep with an undefined delay", async ({ app, query }) => {
      const future = new Date(Date.now() + 600_000);
      const wf = workflow({
        input: z.boolean(),
        async handler(ctx, later) {
          await ctx.sleep({ at: later ? future : at(0), delay: undefined });
          return "continued";
        },
      });

      const start = fn({
        input: z.boolean(),
        async handler(ctx, later) {
          return ctx.start(wf, later, { runId: String(later) });
        },
      });

      const registry = app({ approvals: { wf, start } }, { adapter: target.outbox(dropSignals()) });
      await registry.as(scope).run(start, true);
      await registry.as(scope).run(start, false);
      await handleScheduled(registry, { scheduledTime: Date.now() });
      expect(await registry.workflows.get(wf, "true")).toMatchObject({ status: "waiting" });
      expect(await registry.workflows.get(wf, "false")).toMatchObject({ status: "done", output: "continued" });
      const [row] = await query("select available_at from logic_workflow_runs where run_id = 'true'");
      expect(+new Date(row?.available_at as string | number)).toBe(+future);
    });

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L990-L1017
    check("Node drains a workflow backlog continuously using the existing worker", async ({ app }) => {
      let called = 0;
      const finished = Promise.withResolvers<void>();
      const wf = workflow({
        async handler() {
          if (++called === 4) finished.resolve();

          return true;
        },
      });

      const start = fn({
        input: z.string(),
        async handler(ctx, runId) {
          return ctx.start(wf, undefined, { runId });
        },
      });

      const registry = app({ approvals: { wf, start } }, { adapter: target.databaseQueue({ runIn: "worker" }) });
      for (const runId of ["1", "2", "3", "4"]) await registry.as(scope).run(start, runId);
      const stop = work(registry, { pollEvery: 60_000, concurrency: 1 });
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          finished.promise,
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("backlog did not drain before polling interval")), 3000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
        await stop();
      }

      for (const runId of ["1", "2", "3", "4"]) {
        expect(await registry.workflows.get(wf, runId)).toMatchObject({ status: "done" });
      }
    });

    both(
      "a limit-one sweep claims the oldest eligible run before the job without spending the losing job's attempt",
      async ({ app, query, param, time }) => {
        const order: string[] = [];
        const incoming = event({ payload });
        const ordinary = listener({
          event: () => incoming,
          async handler(ctx) {
            order.push(`job:${ctx.event.attempt}`);
          },
        });

        const wf = workflow({
          async handler(ctx) {
            order.push(ctx.workflow.runId);
          },
        });

        const seed = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.emit(incoming, { value: "ordinary" }, { db: tx });
              await ctx.start(wf, undefined, { runId: "oldest", db: tx });
              await ctx.start(wf, undefined, { runId: "newest", db: tx });
            }),
        });

        const registry = app(
          { approvals: { wf, seed, incoming, ordinary } },
          { adapter: target.databaseQueue({ runIn: "worker" }) },
        );

        await registry.as(scope).run(seed);
        const stamp = (index: number) => (target.dialect === "postgres" ? `${param(index)}::timestamptz` : time(index));
        const due = (index: number) =>
          target.dialect === "postgres"
            ? ["2026-01-01T00:00:00.001001Z", "2026-01-01T00:00:00.001002Z", "2026-01-01T00:00:00.001003Z"][index - 1]
            : +at(index / 1000);

        await query(`update logic_jobs set available_at = ${stamp(1)}`, [due(2)]);
        for (const [runId, index] of [
          ["oldest", 1],
          ["newest", 3],
        ] as const) {
          await query(
            `update logic_workflow_runs set created_at = ${time(1)}, available_at = ${stamp(2)} where run_id = ${param(3)}`,
            [+at(0), due(index), runId],
          );
        }

        expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(order).toEqual(["oldest"]);
        expect(await registry.workflows.get(wf, "newest")).toMatchObject({ status: "waiting" });
        expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(order).toEqual(["oldest", "job:1"]);
        expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(order).toEqual(["oldest", "job:1", "newest"]);
      },
    );

    both(
      "a lost claim retries the slot and creation time breaks equal due times",
      async ({ database, query, time }) => {
        const incoming = event({ payload });
        const order: string[] = [];
        const ordinary = listener({
          event: () => incoming,
          async handler() {
            order.push("job");
          },
        });

        const wf = workflow({
          async handler() {
            order.push("workflow");
          },
        });

        const seed = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.start(wf, undefined, { runId: "x", db: tx });
              await ctx.emit(incoming, { value: "ordinary" }, { db: tx });
            }),
        });

        const adapter = target.databaseQueue({ runIn: "worker" });
        let lost = 0;
        const registry = workflowApp(
          {
            ...database,
            async query(client, statement, params) {
              if (statement === adapter.workflows.statements.claim && lost === 0) {
                lost++;
                return [];
              }

              return database.query(client, statement, params);
            },
          },
          adapter,
          { approvals: { wf, seed, ordinary, incoming } },
        );

        await registry.as(scope).run(seed);
        await query(`update logic_workflow_runs set available_at = ${time(1)}, created_at = ${time(2)}`, [
          +at(2),
          +at(0),
        ]);

        await query(`update logic_jobs set available_at = ${time(1)}, created_at = ${time(2)}`, [+at(2), +at(1)]);
        expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(lost).toBe(1);
        expect(order).toEqual(["workflow"]);
        expect(await query("select attempts from logic_jobs")).toEqual([{ attempts: 0 }]);
        expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(order).toEqual(["workflow", "job"]);
      },
    );

    both(
      "mixed sweeps honor queue priority, keyed order, unique jobs, replacements and outbox grace",
      async ({ app, query, time, jobRows }) => {
        const order: string[] = [];
        const incoming = event({ payload });
        const keyed = listener({
          event: () => incoming,
          key: () => "key",
          async handler(_ctx, data) {
            order.push(`key:${data.value}`);
          },
        });

        const unique = listener({
          event: () => incoming,
          unique: () => "unique",
          queue: "urgent",
          async handler(_ctx, data) {
            order.push(`unique:${data.value}`);
          },
        });

        const replaced = fn({
          async handler() {
            order.push("replaced");
          },
        });

        const slower = fn({
          async handler() {
            order.push("slower");
          },
        });

        const wf = workflow({
          async handler(ctx) {
            order.push(`workflow:${ctx.workflow.runId}`);
          },
        });

        const seed = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              for (const value of ["one", "two", "three"]) await ctx.emit(incoming, { value }, { db: tx });
              await ctx.schedule(slower, undefined, { delay: 1_000, queue: "slower", db: tx });
              await ctx.schedule(replaced, undefined, { delay: 1_000, replace: true, db: tx });
              await ctx.schedule(replaced, undefined, { delay: 2_000, replace: true, db: tx });
              for (const runId of ["1", "2", "3"]) await ctx.start(wf, undefined, { runId, db: tx });
            }),
        });

        const adapter = target.outbox(dropSignals());
        const real = app(
          { approvals: { wf, seed, incoming, keyed, unique, replaced, slower } },
          { adapter, queues: ["urgent", "slower"] },
        );

        await real.as(scope).run(seed);
        expect(await jobRows()).toHaveLength(6);
        expect(await real.jobs.sweep({ limit: 1, queues: ["urgent"] })).toEqual(noWork);
        expect(await real.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
        expect(order).toHaveLength(1);
        expect(order[0]).toMatch(/^workflow:/);
        order.length = 0;
        await query(`update logic_jobs set available_at = ${time(1)}`, [+at(0)]);
        await query(
          `update logic_workflow_runs set created_at = ${time(1)}, available_at = ${time(2)} where status = 'waiting'`,
          [+at(-2), +at(-1)],
        );

        expect(await real.jobs.sweep({ limit: 1, queues: ["urgent", "slower", "default"] })).toEqual({
          ...noWork,
          done: 1,
        });

        expect(order).toEqual(["unique:one"]);
        expect(await real.jobs.sweep({ limit: 1, queues: ["urgent", "slower"] })).toEqual({ ...noWork, done: 1 });
        expect(order).toEqual(["unique:one", "slower"]);
        order.length = 0;
        for (let slot = 0; slot < 6; slot++) {
          expect(await real.jobs.sweep({ limit: 1, queues: ["default"] })).toEqual({ ...noWork, done: 1 });
        }

        expect(order.slice(0, 2).every((name) => name.startsWith("workflow:"))).toBe(true);
        expect(order.filter((name) => name.startsWith("key:"))).toEqual(["key:one", "key:two", "key:three"]);
        expect(order.filter((name) => name === "replaced")).toHaveLength(1);
        expect(await real.jobs.sweep()).toEqual(noWork);
      },
    );

    check("stored depth survives sleep, explicit retry and sweeps of recursive starts", async ({ app }) => {
      const wf = workflow({
        async handler(ctx): Promise<void> {
          await ctx.sleep({ delay: 0 });
          await ctx.step(next, Number(ctx.workflow.runId), { attempts: 1 });
        },
      });

      const next = fn({
        input: z.number(),
        async handler(ctx, parent): Promise<{ runId: string; existing: boolean }> {
          return ctx.start(wf, undefined, { runId: String(parent + 1) });
        },
      });

      const registry = app(
        { approvals: { wf, next } },
        { adapter: target.outbox(dropSignals()), maxEventDepth: 2, onError() {} },
      );

      await registry.as(scope).run(next, 0);
      const result = await registry.jobs.sweep();
      expect(result.failed).toBe(1);
      expect(await registry.workflows.get(wf, "1")).toMatchObject({ status: "done" });
      expect(await registry.workflows.get(wf, "2")).toMatchObject({ status: "failed" });
      expect(await registry.workflows.get(wf, "3")).toBeNull();
      expect(await registry.workflows.retry(wf, "2")).toBe(true);
      expect((await registry.jobs.sweep()).failed).toBe(1);
      expect(await registry.workflows.get(wf, "3")).toBeNull();
    });
  });
}
