import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { at, define, inTest, payload, scope, withWorkflows, workflowApp, type WorkflowTarget } from "../support/workflows.ts";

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
  async handler(ctx, runId) { return ctx.resume(ask, runId, { wait: "decision", value: { value: "yes" } }); },
});
const cancel = mutation({
  async handler(ctx) { return ctx.cancel(ask, "x"); },
});
const modules = { approvals: { ask, start, send, cancel } };

export function workflowCallersSuite(name: string, target: WorkflowTarget) {
  describe(name, () => {
    const check = (label: string, run: () => Promise<void>) => {
      if (target.dialect === "sqlite") test(label, run);
    };

    check("prune captures the cutoff before its transaction opens", () =>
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
        expect(await registry.workflows.get(ask, "finished")).toBeNull();
      }));

    check("start identifies runs by ID and canonical input and generates IDs when omitted", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        const runId = "x";
        expect(await caller.run(start, { runId, value: input })).toEqual({ runId, existing: false });
        const before = await t.registry.workflows.get(ask, runId);
        expect(before).toMatchObject({ input, status: "waiting" });
        expect(await caller.run(start, { runId, value: { right: 2, left: 1 } })).toEqual({ runId, existing: true });
        expect(await caller.try(start, { runId, value: { left: 3, right: 2 } })).toMatchObject({
          ok: false, error: { code: "approvals.ask.differentInput", kind: "rejected" },
        });
        expect(await t.registry.workflows.get(ask, runId)).toEqual(before);
        const first = await caller.run(start, { value: input });
        const second = await caller.run(start, { value: input });
        expect(second.runId).not.toBe(first.runId);
        expect([first.existing, second.existing]).toEqual([false, false]);
      })));

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/client.test.ts#L1253-L1315
    test("a nested start and app write commit or roll back together", () =>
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
          expect(await t.registry.workflows.get(ask, "x")).toBeNull();
          await caller.run(writeAndStart, false);
          expect(await effects(t.db)).toEqual(["request"]);
          expect(await t.registry.workflows.get(ask, "x")).toMatchObject({ input, status: "waiting" });
        });
      }));

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L214-L226
    check("resume distinguishes missing, kept and finished while cancel transitions once", () =>
      withWorkflows(target, ({ app }) => inTest(app(modules), async (t) => {
        const caller = t.as(scope);
        expect(await caller.run(send, "x")).toBe("missing");
        await caller.run(start, { runId: "x", value: input });
        expect(await caller.run(send, "x")).toBe("kept");
        expect(await caller.run(cancel)).toBe(true);
        expect(await caller.run(cancel)).toBe(false);
        expect(await caller.run(send, "x")).toBe("finished");
        expect(await t.registry.workflows.get(ask, "x")).toMatchObject({
          status: "cancelled", finishedAt: at(0).toISOString(),
        });
      })));

    check("operators read and cancel waiting runs by ID after a workflow export is removed", () =>
      withWorkflows(target, async ({ app }) => {
        const decision = workflow({ waits: { decision: payload }, async handler(ctx) { await ctx.wait("decision"); } });
        const begin = mutation({ input: z.string(), async handler(ctx, runId) {
          return ctx.start(decision, undefined, { runId });
        } });
        const registry = app({ approvals: { decision, begin } });
        const retired = app({});
        const name = "approvals.decision";
        for (const [runId, operator] of [["registered", registry], ["removed", retired]] as const) {
          await registry.as(scope).run(begin, runId);
          const waiting = await registry.workflows.get(decision, runId);
          expect(waiting).toMatchObject({ status: "waiting", waitingFor: "decision" });
          expect(await operator.workflows.get(name, runId)).toEqual(waiting);
          expect(await operator.workflows.cancel(name, runId)).toBe(true);
          expect(await operator.workflows.get(name, runId)).toMatchObject({ status: "cancelled" });
        }
        expect(await retired.workflows.get("unknown", "removed")).toBeNull();
        expect(await retired.workflows.cancel("unknown", "removed")).toBe(false);
      }));

    check("a registry with no workflows prunes a run it cancelled by ID", () =>
      withWorkflows(target, async ({ app }) => {
        const registry = app(modules, { adapter: target.databaseQueue({ runIn: "worker" }) });
        await registry.as(scope).run(start, { runId: "x", value: input });
        const { workflows } = app({});
        expect(await workflows.cancel("approvals.ask", "x")).toBe(true);
        const finishedAt = (await workflows.get("approvals.ask", "x"))!.finishedAt!;
        expect(await workflows.prune({ before: new Date(Date.parse(finishedAt) + 1) })).toBe(1);
        expect(await workflows.get("approvals.ask", "x")).toBeNull();
      }));

    check("caller and operator calls refuse a private workflow by identity", () =>
      withWorkflows(target, ({ app }) => {
        const privateAsk = workflow({ id: "ask", waits: { decision: payload }, async handler() {} });
        const call = mutation({
          input: z.enum(["start", "resume", "cancel"]),
          async handler(ctx, operation) {
            if (operation === "start") return ctx.start(privateAsk, undefined, { runId: "x" });
            if (operation === "resume") return ctx.resume(privateAsk, "x", { wait: "decision", value: { value: "no" } });
            return ctx.cancel(privateAsk, "x");
          },
        });
        return inTest(app({ approvals: { ...modules.approvals, call } }), async (t) => {
          for (const operation of ["start", "resume", "cancel"] as const)
            await expect(t.as(scope).run(call, operation)).rejects.toThrow(/register|export/);
          for (const operator of ["get", "retry", "cancel"] as const)
            await expect(t.registry.workflows[operator](privateAsk, "x")).rejects.toThrow(/register|export/);
        });
      }));

    check("commit closes admission while an unawaited start validates the captured input", () =>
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
          expect(await t.registry.workflows.get(validated, "x")).toMatchObject({ input: { value: "original" } });
          expect(await t.registry.workflows.get(validated, "late")).toBeNull();
        });
      }));

    check("unawaited workflow operations serialize and late calls see the ended transaction", () =>
      withWorkflows(target, ({ app }) => {
        let late: (() => Promise<unknown>) | undefined;
        const detached = mutation({
          async handler(ctx) {
            const starting = ctx.start(ask, input, { runId: "x" });
            const resuming = ctx.resume(ask, "x", { wait: "decision", value: { value: "early" } });
            const cancelling = ctx.cancel(ask, "x");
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
          expect(await t.registry.workflows.get(ask, "late")).toBeNull();
        });
      }));

    check("asynchronous validation failure rolls back pending workflow and app writes", () =>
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
          expect(await t.registry.workflows.get(checked, "first")).toBeNull();
          expect(await t.registry.workflows.get(checked, "bad")).toBeNull();
        });
      }));
  });
}
