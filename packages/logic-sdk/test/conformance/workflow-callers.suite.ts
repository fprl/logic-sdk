import { describe, expect } from "bun:test";
import { z } from "zod";
import { at, define, inTest, payload, scope, withWorkflows, workflowApp, workflowTest, type WorkflowTarget } from "../support/workflows.ts";

const { workflow, mutation } = define;
const shape = z.object({ left: z.number(), right: z.number() });
const ask = workflow({ input: shape, waits: { decision: payload }, async handler() {} });
const input = { left: 1, right: 2 };
const start = mutation({
  input: z.object({ runId: z.string().optional(), value: shape }),
  async handler(ctx, args) { return ctx.start(ask, args.value, { runId: args.runId }); },
});
const send = mutation({
  input: z.string(),
  async handler(ctx, runId) { return ctx.resume(ask, { value: "yes" }, { runId, wait: "decision" }); },
});
const cancel = mutation({
  async handler(ctx) { return ctx.cancel(ask, { runId: "x" }); },
});
const modules = { approvals: { ask, start, send, cancel } };

export function workflowCallersSuite(name: string, target: WorkflowTarget) {
  describe(name, () => {
    workflowTest("3a", "prune captures the cutoff before its transaction opens", () =>
      withWorkflows(target, async ({ database, query, time }) => {
        await query(`insert into logic_workflow_runs (workflow,run_id,status,scope,depth,created_at,finished_at)
          values ('approvals.ask','finished','done','{}',1,${time(1)},${time(2)})`, [+at(0), +at(1)]);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const registry = workflowApp({
          ...database,
          async transaction(run) {
            entered.resolve();
            await release.promise;
            return database.transaction(run);
          },
        }, target.databaseQueue(), modules);
        const before = at(2);
        const pruning = registry.workflows.prune({ before });
        await entered.promise;
        before.setTime(+at(0));
        release.resolve();
        expect(await pruning).toBe(1);
        expect(await registry.workflows.get(ask, { runId: "finished" })).toBeNull();
      }));

    workflowTest("3a", "start exposes the raw run and dedupes equivalent raw objects", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        expect(await caller.run(start, { runId: "x", value: input })).toEqual({ runId: "x", existing: false });
        expect(await t.registry.workflows.get(ask, { runId: "x" })).toEqual({
          name: "approvals.ask", status: "waiting", runId: "x", input,
          waitingFor: null, deadline: null, createdAt: at(0).toISOString(), finishedAt: null,
        });
        expect(await caller.run(start, { runId: "x", value: { right: 2, left: 1 } })).toEqual({ runId: "x", existing: true });
      })));

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/oaoo.test.ts#L556-L565
    workflowTest("3a", "a conflicting start refuses the caller and leaves the original run unchanged", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        await caller.run(start, { runId: "x", value: input });
        const before = await t.registry.workflows.get(ask, { runId: "x" });
        expect(await caller.try(start, { runId: "x", value: { left: 3, right: 2 } })).toMatchObject({
          ok: false, error: { code: "approvals.ask.differentInput", kind: "rejected" },
        });
        expect(await t.registry.workflows.get(ask, { runId: "x" })).toEqual(before);
      })));

    workflowTest("3a", "omitting the run ID creates distinct UUIDs", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        const first = await caller.run(start, { value: input });
        const second = await caller.run(start, { value: input });
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
        expect(first.runId).toMatch(uuid);
        expect(second.runId).toMatch(uuid);
        expect(second.runId).not.toBe(first.runId);
        expect([first.existing, second.existing]).toEqual([false, false]);
      })));

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/client.test.ts#L1253-L1315
    workflowTest("3a", "a nested start and app write commit or roll back together", () =>
      withWorkflows(target, ({ app, effect, effects }) => {
        const writeAndStart = mutation({
          input: z.boolean(),
          async handler(ctx, abort) {
            await effect("request", ctx.db);
            await ctx.run(start, { runId: "x", value: input });
            if (abort) throw new Error("rollback request");
          },
        });
        return inTest(app({ approvals: { ...modules.approvals, writeAndStart } }), async (t) => {
          const caller = t.as(scope);
          await expect(caller.run(writeAndStart, true)).rejects.toThrow("rollback request");
          expect(await effects(t.db)).toEqual([]);
          expect(await t.registry.workflows.get(ask, { runId: "x" })).toBeNull();
          await caller.run(writeAndStart, false);
          expect(await effects(t.db)).toEqual(["request"]);
          expect(await t.registry.workflows.get(ask, { runId: "x" })).toMatchObject({ input, status: "waiting" });
        });
      }));

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L214-L226
    workflowTest("3a", "resume distinguishes missing, kept and finished while cancel transitions once", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        expect(await caller.run(send, "x")).toBe("missing");
        await caller.run(start, { runId: "x", value: input });
        expect(await caller.run(send, "x")).toBe("kept");
        expect(await caller.run(cancel)).toBe(true);
        expect(await caller.run(cancel)).toBe(false);
        expect(await caller.run(send, "x")).toBe("finished");
        expect(await t.registry.workflows.get(ask, { runId: "x" })).toMatchObject({
          status: "cancelled", finishedAt: at(0).toISOString(),
        });
      })));

    workflowTest("3a", "caller and operator calls refuse a private workflow by identity", () =>
      withWorkflows(target, ({ app }) => {
        const privateAsk = workflow({ id: "ask", waits: { decision: payload }, async handler() {} });
        const call = mutation({
          input: z.enum(["start", "resume", "cancel"]),
          async handler(ctx, operation) {
            if (operation === "start") return ctx.start(privateAsk, undefined, { runId: "x" });
            if (operation === "resume") return ctx.resume(privateAsk, { value: "no" }, { runId: "x", wait: "decision" });
            return ctx.cancel(privateAsk, { runId: "x" });
          },
        });
        return inTest(app({ approvals: { ...modules.approvals, call } }), async (t) => {
          for (const operation of ["start", "resume", "cancel"] as const)
            await expect(t.as(scope).run(call, operation)).rejects.toThrow(/register|export/);
          for (const operator of ["get", "retry", "cancel"] as const)
            await expect(t.registry.workflows[operator](privateAsk, { runId: "x" })).rejects.toThrow(/register|export/);
        });
      }));

    workflowTest("3a", "commit closes admission while an unawaited start validates the captured input", () =>
      withWorkflows(target, ({ app }) => {
        const checking = Promise.withResolvers<void>();
        const handlerReturned = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
        const validated = workflow({
          input: z.object({ value: z.string() }).transform(async (raw) => {
            checking.resolve();
            await release.promise;
            return raw;
          }),
          async handler() {},
        });
        let late: (() => Promise<unknown>) | undefined;
        const detached = mutation({
          output: z.literal(true).transform((result) => {
            handlerReturned.resolve();
            return result;
          }),
          async handler(ctx) {
            const input = { value: "original" };
            void ctx.start(validated, input, { runId: "x" }).catch((error) => checking.reject(error));
            input.value = "changed";
            late = () => ctx.start(validated, input, { runId: "late" });
            return true as const;
          },
        });
        return inTest(app({ approvals: { validated, detached } }), async (t) => {
          let committed = false;
          const result = t.as(scope).run(detached).then(() => { committed = true; });
          try {
            await Promise.race([Promise.all([checking.promise, handlerReturned.promise]), result]);
            await nextTurn();
            expect(committed).toBe(false);
            const lateResult = Promise.resolve().then(() => late!()).then(
              () => ({ outcome: "resolved" }),
              (error: unknown) => ({ outcome: "rejected", error }),
            );
            expect(await Promise.race([lateResult, nextTurn().then(() => ({ outcome: "pending" }))])).toMatchObject({
              outcome: "rejected", error: expect.objectContaining({ message: expect.stringMatching(/admission|returned|closed/i) }),
            });
          } finally {
            release.resolve();
            await result;
          }
          expect(await t.registry.workflows.get(validated, { runId: "x" })).toMatchObject({ input: { value: "original" } });
          expect(await t.registry.workflows.get(validated, { runId: "late" })).toBeNull();
        });
      }));

    workflowTest("3a", "unawaited workflow operations serialize and late calls see the ended transaction", () =>
      withWorkflows(target, ({ app }) => {
        let late: (() => Promise<unknown>) | undefined;
        const detached = mutation({
          async handler(ctx) {
            const starting = ctx.start(ask, input, { runId: "x" });
            const resuming = ctx.resume(ask, { value: "early" }, { runId: "x", wait: "decision" });
            const cancelling = ctx.cancel(ask, { runId: "x" });
            late = () => ctx.start(ask, input, { runId: "late" });
            return { starting, resuming, cancelling };
          },
        });
        return inTest(app({ approvals: { ...modules.approvals, detached } }), async (t) => {
          const result = await t.as(scope).run(detached);
          expect(await result.starting).toEqual({ runId: "x", existing: false });
          expect(await result.resuming).toBe("kept");
          expect(await result.cancelling).toBe(true);
          await expect(late!()).rejects.toThrow(/transaction had ended/);
          expect(await t.registry.workflows.get(ask, { runId: "late" })).toBeNull();
        });
      }));

    workflowTest("3a", "asynchronous validation failure rolls back pending workflow and app writes", () =>
      withWorkflows(target, ({ app, effect, effects }) => {
        const checked = workflow({
          input: z.string().refine(async (value) => value === "valid", "bad workflow input"),
          async handler() {},
        });
        const detached = mutation({
          async handler(ctx) {
            await effect("request", ctx.db);
            void ctx.start(checked, "valid", { runId: "first" });
            void ctx.start(checked, "invalid", { runId: "bad" });
          },
        });
        return inTest(app({ approvals: { checked, detached } }), async (t) => {
          await expect(t.as(scope).run(detached)).rejects.toThrow(/input/);
          expect(await effects(t.db)).toEqual([]);
          expect(await t.registry.workflows.get(checked, { runId: "first" })).toBeNull();
          expect(await t.registry.workflows.get(checked, { runId: "bad" })).toBeNull();
        });
      }));
  });
}
