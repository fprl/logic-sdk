import { describe, expect, test } from "bun:test";
import { z } from "zod";

import type { Job, SqlDatabase } from "../../src/index.ts";
import { watchTransactions, type Connections } from "../support/workflow-connections.ts";
import {
  at,
  define,
  dropSignals,
  expireLease,
  noWork,
  payload,
  scope,
  workflowApp,
  workflowDb,
  type WorkflowTarget,
} from "../support/workflows.ts";

const { workflow, fn, event, listener } = define;

export function workflowRaceSuite(
  name: string,
  target: Pick<WorkflowTarget, "outbox" | "databaseQueue">,
  open: () => Promise<Connections>,
) {
  describe(name, () => {
    type Pool = {
      connect(): SqlDatabase;
      disconnect(database: SqlDatabase): Promise<void>;
      dialect: Connections["dialect"];
    };
    const race = (title: string, run: (pool: Pool) => Promise<void>) => {
      test(title, async () => {
        const db = await open();
        const peers = new Map<SqlDatabase, () => Promise<void>>();
        try {
          await run({
            dialect: db.dialect,
            connect() {
              const peer = db.connect();
              peers.set(peer.database, peer.close);
              return peer.database;
            },
            async disconnect(database) {
              const close = peers.get(database);
              peers.delete(database);
              await close?.();
            },
          });
        } finally {
          await Promise.all([...peers.values()].map((close) => close()));
          await db.close();
        }
      });
    };

    race(
      "renewal protects a turn past its original lease and stops at fifteen minutes",
      async ({ connect, dialect }) => {
        const database = connect();
        const peer = connect();
        const { query: sql, time } = workflowDb(peer, dialect);
        const adapter = () => target.outbox(dropSignals(), { lease: 30 });
        const stored = adapter();
        const { clock, extend } = stored.workflows.statements;
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const renewed = Promise.withResolvers<void>();
        const capped = Promise.withResolvers<void>();
        const remote = fn({
          async handler() {
            entered.resolve();
            await release.promise;
          },
        });

        const wf = workflow({
          async handler(ctx) {
            await ctx.step(remote);
          },
        });

        const start = fn({
          async handler(ctx) {
            await ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const modules = { approvals: { wf, start, remote } };
        const extensions = new Map<unknown, boolean>();
        let renewAt = +at(0.02);
        const worker = workflowApp(
          {
            ...database,
            async query(client, text, params) {
              if (text === clock) return database.query(client, text, [+at(0)]);
              if (text !== extend) return database.query(client, text, params);

              const rows = await database.query(client, text, [renewAt, ...params.slice(1)]);
              if (rows[0]) extensions.set(client, Boolean(rows[0].extended));

              return rows;
            },
            async transaction(fn) {
              let extended: boolean | undefined;
              const result = await database.transaction(async (client) => {
                const value = await fn(client);
                extended = extensions.get(client);
                extensions.delete(client);
                return value;
              });

              if (extended !== undefined) (extended ? renewed : capped).resolve();

              return result;
            },
          },
          stored,
          modules,
        );

        const competitor = workflowApp(
          {
            ...peer,
            query(client, text, params) {
              return peer.query(client, text, text === clock ? [+at(0.04)] : params);
            },
          },
          adapter(),
          modules,
        );

        const hasExtendedLease = async () =>
          Boolean(
            (await sql(`select available_at = ${time(1)} as extended from logic_workflow_runs`, [+at(0.05)]))[0]
              ?.extended,
          );

        await worker.as(scope).run(start);
        await sql(`update logic_workflow_runs set available_at = ${time(1)}`, [+at(0)]);
        const turning = worker.jobs.sweep({ limit: 1 });
        try {
          await Promise.race([entered.promise, turning]);
          await Promise.race([renewed.promise, turning]);
          expect(await hasExtendedLease()).toBe(true);
          expect(await competitor.jobs.sweep({ limit: 1 })).toEqual(noWork);
          renewAt = +at(900);
          await Promise.race([capped.promise, turning]);
          expect(await hasExtendedLease()).toBe(true);
        } finally {
          release.resolve();
          expect(await turning).toEqual({ ...noWork, done: 1 });
        }
      },
    );

    // https://github.com/vercel/workflow/blob/e6e647d9a99f31cb7ab6cbe34372b2954f1714cf/packages/world-postgres/test/atomic-start-hook.test.ts#L650-L676
    race(
      "competing committed connections create one run and only the winning input reaches execution",
      async ({ connect }) => {
        const arrived = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const competingEntered = Promise.withResolvers<void>();
        const wf = workflow({
          input: z.string(),
          async handler(_ctx, value) {
            return value;
          },
        });

        const start = fn({
          input: z.string(),
          handler: (ctx, value) =>
            ctx.db.transaction(async (tx) => {
              const result = await ctx.start(wf, value, { runId: "same", db: tx });
              if (value === "first") {
                arrived.resolve();
                await release.promise;
              }

              return result;
            }),
        });

        const modules = { approvals: { wf, start } };
        const adapter = () => target.outbox(dropSignals());
        const first = workflowApp(connect(), adapter(), modules);
        const other = connect();
        const transaction = other.db.transaction.bind(other.db);
        other.db.transaction = (work: Parameters<SqlDatabase["transaction"]>[0]) => {
          competingEntered.resolve();
          return transaction(work);
        };

        const second = workflowApp(other, adapter(), modules);
        const pending = first.as(scope).run(start, "first");
        try {
          await Promise.race([arrived.promise, pending]);
          const competing = second.as(scope).try(start, "second");
          await Promise.race([competingEntered.promise, competing]);
          release.resolve();
          expect(await competing).toMatchObject({ ok: false, error: { code: "approvals.wf.differentInput" } });
        } finally {
          release.resolve();
          await pending;
        }

        await second.jobs.sweep();
        expect(await second.workflows.get(wf, "same")).toMatchObject({ status: "done", output: "first" });
      },
    );

    race("concurrent start and prune leave a newly inserted run under the reused ID", async ({ connect, dialect }) => {
      const wf = workflow({
        input: z.string(),
        async handler(_ctx, value) {
          return value;
        },
      });

      const start = fn({
        input: z.string(),
        async handler(ctx, value) {
          return ctx.start(wf, value, { runId: "reused" });
        },
      });

      const modules = { approvals: { wf, start } };
      const app = (database: SqlDatabase) => workflowApp(database, target.outbox(dropSignals()), modules);
      const first = app(connect());
      await first.as(scope).run(start, "old input");
      expect(await first.workflows.cancel(wf, "reused")).toBe(true);
      const cutoff = new Date(Date.now() + 60_000);
      const starter = connect();
      const release = Promise.withResolvers<void>();
      const beforeCommit = Promise.withResolvers<void>();
      let starting: Promise<{ runId: string; existing: boolean }>;
      if (dialect === "postgres") {
        let paused = false;
        const newRegistry = app({
          ...starter,
          async query(on, statement, params) {
            const rows = await starter.query(on, statement, params);
            if (!paused && rows.length === 0 && /insert\s+into\s+"?logic_workflow_runs\b/i.test(statement)) {
              paused = true;
              beforeCommit.resolve();
              await release.promise;
            }

            return rows;
          },
        });

        starting = newRegistry.as(scope).run(start, "new input");
        try {
          const collided = await Promise.race([beforeCommit.promise.then(() => true), starting.then(() => false)]);
          expect(collided).toBe(true);
          expect(await first.workflows.prune({ before: cutoff })).toBe(1);
        } finally {
          release.resolve();
          await starting.catch(() => {});
        }
      } else {
        const pruningDb = connect();
        const pruner = app({
          ...pruningDb,
          transaction: (fn) =>
            pruningDb.transaction(async (tx) => {
              const result = await fn(tx);
              beforeCommit.resolve();
              await release.promise;
              return result;
            }),
        });

        const prune = pruner.workflows.prune({ before: cutoff });
        const entering = Promise.withResolvers<void>();
        const newRegistry = app({
          ...starter,
          transaction(fn) {
            entering.resolve();
            return starter.transaction(fn);
          },
        });

        try {
          await Promise.race([beforeCommit.promise, prune]);
          starting = newRegistry.as(scope).run(start, "new input");
          await Promise.race([entering.promise, starting]);
        } finally {
          release.resolve();
          expect(await prune).toBe(1);
        }
      }

      expect(await starting).toEqual({ runId: "reused", existing: false });
      expect(await first.workflows.get(wf, "reused")).toMatchObject({ input: "new input", status: "waiting" });
    });

    race("concurrent resumes settle an open occurrence only once", async ({ connect }) => {
      const wf = workflow({
        waits: { decision: payload },
        async handler(ctx) {
          return [await ctx.wait("decision"), await ctx.wait("decision", { timeout: 0 })];
        },
      });

      const start = fn({
        async handler(ctx) {
          return ctx.start(wf, undefined, { runId: "x" });
        },
      });

      const send = fn({
        input: z.string(),
        async handler(ctx, value) {
          return ctx.resume(wf, "x", { wait: "decision", value: { value } });
        },
      });

      const modules = { approvals: { wf, start, send } };
      const first = workflowApp(connect(), target.outbox(dropSignals()), modules);
      const second = workflowApp(connect(), target.outbox(dropSignals()), modules);
      await first.as(scope).run(start);
      expect(await first.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
      const ready = Promise.withResolvers<void>();
      const results = [first, second].map(async (registry, index) => {
        const value = String(index);
        await ready.promise;
        return { value, outcome: await registry.as(scope).run(send, value) };
      });

      ready.resolve();
      const accepted = await Promise.all(results);
      expect(accepted.map(({ outcome }) => outcome).sort()).toEqual(["kept", "resumed"]);
      await first.jobs.sweep();
      expect(await first.workflows.get(wf, "x")).toMatchObject({
        status: "done",
        output: [
          { value: accepted.find(({ outcome }) => outcome === "resumed")!.value },
          { value: accepted.find(({ outcome }) => outcome === "kept")!.value },
        ],
      });
    });

    // https://github.com/earendil-works/absurd/blob/eb362734b02e51a167a3cb0b5b306424f74406b2/tests/test_events.py#L285-L351
    race(
      "a committed resume racing a park reaches exactly one occurrence without a wake",
      async ({ connect, dialect }) => {
        const parked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const senderEntered = Promise.withResolvers<void>();
        const wf = workflow({
          waits: { decision: payload },
          async handler(ctx) {
            const first = await ctx.wait("decision");
            const second = await ctx.wait("decision", { timeout: 0 });
            return [first, second];
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const send = fn({
          async handler(ctx) {
            return ctx.resume(wf, "x", { wait: "decision", value: { value: "racing" } });
          },
        });

        const modules = { approvals: { wf, start, send } };
        const db = watchTransactions(connect(), dialect, {
          async beforeCommit(change) {
            if (change.parks.some((run) => run.run_id === "x")) {
              parked.resolve();
              await release.promise;
            }
          },
        });

        const senderDb = connect();
        const runner = workflowApp(db, target.outbox(dropSignals()), modules);
        const sender = workflowApp(
          {
            ...senderDb,
            transaction(fn) {
              senderEntered.resolve();
              return senderDb.transaction(fn);
            },
          },
          target.outbox(dropSignals()),
          modules,
        );

        await runner.as(scope).run(start);
        const sweeping = runner.jobs.sweep({ limit: 1 });
        try {
          await Promise.race([parked.promise, sweeping]);
          const resuming = sender.as(scope).run(send);
          await Promise.race([senderEntered.promise, resuming]);
          release.resolve();
          expect(await resuming).toBe("resumed");
        } finally {
          release.resolve();
          await sweeping;
        }

        await sender.jobs.sweep();
        expect(await sender.workflows.get(wf, "x")).toMatchObject({
          status: "done",
          output: [{ value: "racing" }, null],
        });
      },
    );

    // https://github.com/vercel/workflow/blob/e6e647d9a99f31cb7ab6cbe34372b2954f1714cf/packages/core/src/hook-sleep-interaction.test.ts#L358-L481
    race(
      "a committed deadline and resume race settle the timeout once and retain the value for the next wait",
      async ({ connect, dialect }) => {
        const wf = workflow({
          waits: { decision: payload },
          async handler(ctx) {
            const first = await ctx.wait("decision", { timeout: 3_600_000 });
            const next = await ctx.wait("decision");
            return [first, next];
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const send = fn({
          async handler(ctx) {
            return ctx.resume(wf, "x", { wait: "decision", value: { value: "after" } });
          },
        });

        const modules = { approvals: { wf, start, send } };
        const senderDb = connect();
        const senderEntered = Promise.withResolvers<void>();
        const sender = workflowApp(
          {
            ...senderDb,
            transaction(fn) {
              senderEntered.resolve();
              return senderDb.transaction(fn);
            },
          },
          target.outbox(dropSignals()),
          modules,
        );

        const sweeper = workflowApp(connect(), target.outbox(dropSignals()), modules);
        await sweeper.as(scope).run(start);
        await sweeper.jobs.sweep({ limit: 1 });
        const lock = connect();
        const env = workflowDb(lock, dialect);
        const probe = dialect === "postgres" ? workflowDb(connect(), dialect) : undefined;
        const pid =
          dialect === "postgres"
            ? (await workflowDb(senderDb, dialect).query("select pg_backend_pid() as pid"))[0]?.pid
            : undefined;

        let resuming: Promise<string> | undefined;
        await lock.transaction(async (tx) => {
          if (dialect === "postgres") {
            await env.query("select run_id from logic_workflow_runs where run_id = 'x' for update", [], tx);
          }

          resuming = sender.as(scope).run(send);
          await Promise.race([senderEntered.promise, resuming]);
          if (probe) {
            let blocked = false;
            for (let attempt = 0; attempt < 100 && !blocked; attempt++) {
              const [row] = await probe.query("select cardinality(pg_blocking_pids($1)) as count", [pid]);
              blocked = Number(row?.count) > 0;
            }

            expect(blocked).toBe(true);
          }

          const clock = dialect === "postgres" ? "clock_timestamp()" : "cast(unixepoch('subsec') * 1000 as integer)";
          await env.query(
            `with sampled as (select ${clock} as now) update logic_workflow_runs
          set deadline = sampled.now, available_at = sampled.now from sampled where run_id = 'x'`,
            [],
            tx,
          );
        });

        const [outcome] = await Promise.all([resuming!, sweeper.jobs.sweep()]);
        expect(["kept", "resumed"]).toContain(outcome);
        await sweeper.jobs.sweep();
        expect(await sweeper.workflows.get(wf, "x")).toMatchObject({
          status: "done",
          output: [null, { value: "after" }],
        });

        expect(await sweeper.jobs.sweep()).toEqual(noWork);
      },
    );

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflowtest/store.go#L133-L147
    race(
      "an active claim excludes duplicate wakes and sweepers while another ID can advance",
      async ({ connect, dialect }) => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const wake: Job[] = [];
        const calls: string[] = [];
        const work = fn({
          input: z.string(),
          async handler(_ctx, runId) {
            calls.push(runId);
            if (runId === "held") {
              entered.resolve();
              await release.promise;
            }

            return runId;
          },
        });

        const wf = workflow({
          async handler(ctx) {
            return ctx.step(work, ctx.workflow.runId);
          },
        });

        const start = fn({
          input: z.string(),
          async handler(ctx, runId) {
            return ctx.start(wf, undefined, { runId });
          },
        });

        const modules = { approvals: { wf, start, work } };
        const database = connect();
        const owner = workflowApp(
          database,
          target.outbox(
            {
              async deliver(jobs) {
                wake.push(...jobs);
              },
            },
            { lease: 3_600_000 },
          ),
          modules,
        );

        const peer = workflowApp(connect(), target.outbox(dropSignals(), { lease: 3_600_000 }), modules);
        await owner.as(scope).run(start, "held");
        const holding = owner.jobs.run(wake[0]!);
        try {
          await Promise.race([entered.promise, holding]);
          await peer.as(scope).run(start, "other");
          const [duplicate, result] = await Promise.all([peer.jobs.run(wake[0]!), peer.jobs.sweep()]);
          expect(duplicate).toBe("done");
          expect(result).toEqual({ ...noWork, done: 1 });
          expect(await peer.workflows.get(wf, "other")).toMatchObject({ status: "done" });
        } finally {
          release.resolve();
          await holding;
        }

        expect(calls).toEqual(["held", "other"]);
        expect(await workflowDb(database, dialect).jobRows()).toEqual([]);
      },
    );

    race(
      "duplicate delivery and sweep race for one due run without inserting or failing a wake",
      async ({ connect, dialect }) => {
        const messages: Job[] = [];
        const failures: unknown[] = [];
        let calls = 0;
        const wf = workflow({
          async handler() {
            return ++calls;
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const modules = { approvals: { wf, start } };
        const database = connect();
        const producer = workflowApp(
          database,
          target.outbox({
            async deliver(jobs) {
              messages.push(...jobs);
            },
          }),
          modules,
        );

        const consumer = workflowApp(connect(), target.outbox(dropSignals()), modules, {
          onError: (e) => {
            failures.push(e);
          },
        });

        const sweep = workflowApp(connect(), target.outbox(dropSignals()), modules, {
          onError: (e) => {
            failures.push(e);
          },
        });

        await producer.as(scope).run(start);
        const results = await Promise.all([
          consumer.jobs.run(messages[0]!),
          sweep.jobs.sweep(),
          producer.jobs.run(messages[0]!),
        ]);

        expect(results[0]).toBe("done");
        expect(results[2]).toBe("done");
        expect(calls).toBe(1);
        expect(failures).toEqual([]);
        expect(await workflowDb(database, dialect).jobRows()).toEqual([]);
        expect(await producer.workflows.get(wf, "x")).toMatchObject({ status: "done", output: 1 });
      },
    );

    race(
      "a step still running when its run is cancelled can finish: its calls run and their jobs go out",
      async ({ connect, dialect }) => {
        const database = connect();
        const env = workflowDb(database, dialect);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const received: string[] = [];
        const happened = event({ payload });
        const onEvent = listener({
          event: () => happened,
          async handler(_ctx, message) {
            received.push(message.value);
          },
        });

        const remote = fn({
          async handler(ctx) {
            entered.resolve();
            await release.promise;
            await ctx.run(record, undefined, { signal: new AbortController().signal });
          },
        });

        const record = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await ctx.emit(happened, { value: "committed late" }, { db: tx });
            }),
        });

        const wf = workflow({
          async handler(ctx) {
            await ctx.step(remote);
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const modules = { approvals: { wf, start, remote, record, happened, onEvent } };
        const worker = workflowApp(database, target.databaseQueue({ lease: 90 }), modules);
        const operator = workflowApp(connect(), target.databaseQueue(), modules);
        const turning = worker.as(scope).run(start);
        try {
          await Promise.race([entered.promise, turning]);
          expect(await operator.workflows.cancel(wf, "x")).toBe(true);
          await turning;
        } finally {
          release.resolve();
          await turning;
        }

        // The step is detached from the turn. Wait for its own delivery without a sweep.
        for (let i = 0; i < 100; i++) {
          if (received.length && !(await env.jobRows()).length) break;

          await Bun.sleep(10);
        }

        expect(received).toEqual(["committed late"]);
        expect(await env.jobRows()).toEqual([]);
        expect(await operator.workflows.get(wf, "x")).toMatchObject({ status: "cancelled" });
      },
    );

    race(
      "a step keeps its stepId across attempts and an interrupted last try is unknown",
      async ({ connect, dialect }) => {
        const env = workflowDb(connect(), dialect);
        const attempts: (string | undefined)[] = [];
        const remote = fn({
          async handler(ctx) {
            attempts.push(ctx.stepId);
            if (attempts.length === 1) throw new Error("retry");

            return "provider result";
          },
        });

        const wf = workflow({
          async handler(ctx) {
            return ctx.step(remote, undefined, { attempts: 2 });
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        let interrupted = false;
        const database = watchTransactions(connect(), dialect, {
          beforeCommit({ steps }) {
            if (steps.some((entry) => entry.status === "done")) {
              interrupted = true;
              throw new Error("connection lost before recording");
            }
          },
        });

        const registry = workflowApp(
          database,
          target.outbox(dropSignals(), { backoff: () => 60_000, lease: 3_600_000 }),
          { approvals: { wf, start, remote } },
          { onError() {} },
        );

        await registry.as(scope).run(start);
        await registry.jobs.sweep();
        expect(await registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        await env.query(`update logic_workflow_runs set available_at = ${env.time(1)}`, [+at(0)]);
        await registry.jobs.sweep({ limit: 1 });
        expect(interrupted).toBe(true);
        expect(attempts[0]).toBeString();
        expect(attempts).toEqual([attempts[0], attempts[0]]);
        await expireLease(env, "x");
        expect(await registry.jobs.sweep()).toEqual({ ...noWork, failed: 1 });
        expect(await registry.workflows.get(wf, "x")).toMatchObject({
          status: "failed",
          error: { reason: "unknownOutcome" },
        });

        expect(attempts).toHaveLength(2);
      },
    );

    race(
      "reopening the database preserves a committed result and an open wait",
      async ({ connect, disconnect, dialect }) => {
        const firstDb = connect();
        const write = fn({
          handler: (ctx) =>
            ctx.db.transaction(async (tx) => {
              await workflowDb(firstDb, dialect).effect("once", tx);
              return "stored";
            }),
        });

        const wf = workflow({
          waits: { decision: payload },
          async handler(ctx) {
            const first = await ctx.step(write);
            return [first, await ctx.wait("decision", { timeout: 3_600_000 })];
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const resume = fn({
          async handler(ctx) {
            return ctx.resume(wf, "x", { wait: "decision", value: { value: "yes" } });
          },
        });

        const modules = { approvals: { wf, write, start, resume } };
        const first = workflowApp(firstDb, target.outbox(dropSignals()), modules);
        await first.as(scope).run(start);
        expect(await first.jobs.sweep()).toEqual({ ...noWork, done: 1 });
        const parked = await first.workflows.get(wf, "x");
        expect(parked).toMatchObject({ status: "waiting", waitingFor: "decision", deadline: expect.any(String) });
        await disconnect(firstDb);
        const secondDb = connect();
        const second = workflowApp(secondDb, target.outbox(dropSignals()), modules);
        expect(await second.jobs.sweep()).toEqual(noWork);
        expect(await second.workflows.get(wf, "x")).toEqual(parked);
        expect(await second.as(scope).run(resume)).toBe("resumed");
        await second.jobs.sweep();
        expect(await second.workflows.get(wf, "x")).toMatchObject({
          status: "done",
          output: ["stored", { value: "yes" }],
        });

        expect(await workflowDb(secondDb, dialect).effects()).toEqual(["once"]);
      },
    );

    // https://github.com/vercel/workflow/blob/e6e647d9a99f31cb7ab6cbe34372b2954f1714cf/packages/core/src/runtime/world-local-restart-recovery.test.ts#L357-L421
    race(
      "crashes on either side of dispatch spend tries and preserve the stepId and committed effect",
      async ({ connect, dialect }) => {
        const env = workflowDb(connect(), dialect);
        const attempts: Array<string | undefined> = [];
        const admissions: number[] = [];
        let phase: "before" | "after" | "recover" | "operator" = "before";
        let recordInterrupted = false;
        let reserved: string | undefined;
        const remote = fn({
          async handler(ctx) {
            attempts.push(ctx.stepId);
            await ctx.db.transaction(async (tx) => {
              if (!(await env.effects(tx)).length) await env.effect("once", tx);
            });

            if (phase === "recover") throw new Error("provider unavailable");

            return attempts.length;
          },
        });

        const wf = workflow({
          async handler(ctx) {
            return ctx.step(remote, undefined, { attempts: 4 });
          },
        });

        const start = fn({
          async handler(ctx) {
            return ctx.start(wf, undefined, { runId: "x" });
          },
        });

        const modules = { approvals: { wf, remote, start } };
        const database = watchTransactions(connect(), dialect, {
          afterCommit({ reservations }) {
            admissions.push(...reservations.map((entry) => Number(entry.attempts)));
            if (phase !== "before" || !reservations.length) return;

            reserved = String(reservations[0]!.step_id);
            throw new Error("lost connection after admission");
          },
          beforeCommit({ steps }) {
            if (phase !== "after" || !steps.some((entry) => entry.status === "done")) return;

            recordInterrupted = true;
            throw new Error("lost connection before recording outcome");
          },
        });

        const runner = workflowApp(
          {
            ...database,
            query(on, text, args) {
              if (recordInterrupted) return Promise.reject(new Error("connection lost"));

              return database.query(on, text, args);
            },
          },
          target.outbox(dropSignals(), { lease: 3_600_000 }),
          modules,
          { onError() {} },
        );

        const recovery = watchTransactions(connect(), dialect, {
          afterCommit({ reservations }) {
            admissions.push(...reservations.map((entry) => Number(entry.attempts)));
          },
        });

        const survivor = workflowApp(
          recovery,
          target.outbox(dropSignals(), { lease: 3_600_000, backoff: () => 1_800_000 }),
          modules,
          { onError() {} },
        );

        await runner.as(scope).run(start);
        await runner.jobs.sweep({ limit: 1 }).catch((e) => {
          if (!reserved) throw e;
        });

        expect(reserved).toBeTruthy();
        expect(attempts).toEqual([]);
        expect(await env.effects()).toEqual([]);
        await expireLease(env, "x");
        phase = "after";
        await runner.jobs.sweep({ limit: 1 }).catch((e) => {
          if (!recordInterrupted) throw e;
        });

        expect(recordInterrupted).toBe(true);
        expect(attempts).toEqual([reserved]);
        expect(await env.effects()).toEqual(["once"]);
        await expireLease(env, "x");
        phase = "recover";
        expect(await survivor.jobs.sweep()).toEqual({ ...noWork, done: 1 });
        expect(attempts).toEqual([reserved, reserved]);
        expect(await env.effects()).toEqual(["once"]);
        expect(await survivor.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        expect(await survivor.jobs.sweep()).toEqual(noWork);
        await env.query(`update logic_workflow_runs set available_at = ${env.time(1)} where run_id = 'x'`, [0]);
        expect(await survivor.jobs.sweep()).toEqual({ ...noWork, failed: 1 });
        expect(await survivor.workflows.get(wf, "x")).toMatchObject({ status: "failed", error: { reason: "threw" } });
        phase = "operator";
        expect(await survivor.workflows.retry(wf, "x")).toBe(true);
        expect(await survivor.jobs.sweep()).toEqual({ ...noWork, done: 1 });
        expect(attempts).toEqual([reserved, reserved, reserved, reserved]);
        expect(admissions).toEqual([1, 2, 3, 4, 1]);
        expect(await env.effects()).toEqual(["once"]);
        expect(await survivor.workflows.get(wf, "x")).toMatchObject({ status: "done", output: 4 });
      },
    );
  });
}
