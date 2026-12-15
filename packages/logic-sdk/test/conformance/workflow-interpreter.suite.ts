import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { AppError, type WorkflowDef } from "../../src/index.ts";
import { createTestRegistry } from "../../src/testing.ts";
import { at, define, dropSignals, inTest, payload, scope, withWorkflows, workflowApp, type AppOptions, type WorkflowTarget } from "../support/workflows.ts";

const { workflow, mutation, action, query, error, event, listener } = define;

function launch<O>(wf: WorkflowDef<undefined, O>) {
  return mutation({
    input: z.string().optional(),
    async handler(ctx, id) { return ctx.start(wf, undefined, { runId: id ?? "x" }); },
  });
}

function resume<O>(wf: WorkflowDef<unknown, O, { decision: typeof payload }>) {
  return mutation({
    input: z.object({ id: z.string().default("x"), value: z.string() }),
    async handler(ctx, { id, value }) { return ctx.resume(wf, id, { wait: "decision", value: { value } }); },
  });
}

export function workflowInterpreterSuite(name: string, target: WorkflowTarget) {
  describe(name, () => {
    type Env = Parameters<Parameters<typeof withWorkflows>[1]>[0];
    const both = (label: string, run: (env: Env) => Promise<void>, timeout?: number) =>
      test(label, () => withWorkflows(target, run), timeout);
    const check: typeof both = (...args) => {
      if (target.dialect === "sqlite") both(...args);
    };

    // https://github.com/laravel/rust-framework/blob/e67594d1f2f941b69cd873c1f20aee96cce907c7/tests/workflows.rs#L162-L221
    check("starts with raw input, runs inline using parsed input and exposes parsed output", async ({ app }) => {
      const seen: string[] = [];
      const wf = workflow({
        id: "approval",
        input: z.string().transform(Number),
        output: z.string().transform(Number),
        async handler(ctx, value) {
          seen.push(ctx.workflow.name, ctx.workflow.runId, ctx.workflow.createdAt);
          return String(value + 1);
        },
      });
      const start = mutation({ async handler(ctx) { return ctx.start(wf, "9", { runId: "x" }); } });
      await inTest(app({ approvals: { wf, start } }), async (t) => {
        await t.as(scope).run(start);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ input: "9", output: 10, status: "done" });
        expect(seen).toEqual(["approvals.approval", "x", at(0).toISOString()]);
      }, "inline");
    });

    // https://github.com/get-convex/workflow/blob/70b88be23429aad822bc1c4284c3b225e1a468f5/src/client/stepContext.test.ts#L178-L209
    both("replays the cached branch and keeps the original relative sleep deadline", async ({ app }) => {
      let current = "left";
      const read = query({ async handler() { return current; } });
      let entered = 0;
      let caught = 0;
      let finalized = 0;
      const finish = action({ input: z.string(), async handler(_ctx, side) { return side; } });
      const wf = workflow({ async handler(ctx) {
        entered++;
        const side = await ctx.run(read);
        try {
          await ctx.sleep({ delay: 1_499.0004 });
        } catch {
          caught++;
        } finally {
          finalized++;
        }
        await ctx.sleep({ at: at(7.5) });
        return await ctx.run(finish, side);
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { read, finish, wf, start } }), async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        current = "right";
        await t.jobs.drain({ until: at(1.499) });
        expect([entered, caught, finalized]).toEqual([1, 0, 0]);
        await t.jobs.drain({ until: at(1.5) });
        expect([entered, caught, finalized]).toEqual([2, 0, 1]);
        await t.jobs.drain({ until: at(7.499) });
        expect([entered, caught, finalized]).toEqual([2, 0, 1]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        await t.jobs.drain({ until: at(7.5) });
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "done", output: "left", finishedAt: at(7.5).toISOString(),
        });
      });
    });

    check("a long turn hands off before starting its next step", async ({ app }) => {
      let clock: (seconds: number) => void;
      let calls = 0;
      const slow = action({ async handler() {
        if (++calls === 1) clock(601);
      } });
      const wf = workflow({ async handler(ctx) {
        await ctx.run(slow);
        await ctx.run(slow);
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, slow } }), async (t, setClock) => {
        clock = setClock;
        await t.as(scope).run(start);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        expect(calls).toBe(1);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done" });
        expect(calls).toBe(2);
      }, "inline");
    });

    // https://github.com/cloudflare/workers-sdk/blob/1cbe8475d29f83c91099b04ff8fafa5cfa5aa5b8/packages/workflows-shared/tests/context.test.ts#L206-L250
    check("counts repeated names independently across intervening names and replay", async ({ app }) => {
      let calls = 0;
      const next = query({ async handler() { return ++calls; } });
      const wf = workflow({ async handler(ctx) {
        const a = await ctx.run(next, undefined, { step: "a" });
        const b = await ctx.run(next, undefined, { step: "b" });
        await ctx.sleep({ delay: 1_000 });
        const c = await ctx.run(next, undefined, { step: "a" });
        return [a, b, c];
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, next } }), async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain({ until: at(1) });
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: [1, 2, 3] });
        expect(calls).toBe(3);
      });
    });

    // https://github.com/cloudflare/workers-sdk/blob/1cbe8475d29f83c91099b04ff8fafa5cfa5aa5b8/packages/workflows-shared/tests/engine.test.ts#L482-L583
    check("custom step IDs settle the correct named wait and parse a resumed value once", async ({ app }) => {
      const decision = payload.transform(({ value }) => ({ value: value + "!" }));
      const wf = workflow({
        waits: { primary: decision, secondary: decision },
        async handler(ctx) {
          const primary = await ctx.wait("primary", { step: "first", timeout: 5_000 });
          const secondary = await ctx.wait("secondary", { step: "second" });
          return [primary, secondary];
        },
      });
      const start = launch(wf);
      const send = mutation({
        input: z.enum(["primary", "secondary"]),
        async handler(ctx, wait) {
          return ctx.resume(wf, "x", { wait, value: { value: wait } });
        },
      });
      await inTest(app({ approvals: { wf, start, send } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "waiting", waitingFor: "primary", deadline: at(5).toISOString(),
        });
        expect(await caller.run(send, "secondary")).toBe("kept");
        expect(await caller.run(send, "primary")).toBe("resumed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "done", output: [{ value: "primary!" }, { value: "secondary!" }],
        });
        expect(await caller.run(send, "primary")).toBe("finished");
      });
    });

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/dbos.test.ts#L254-L269
    check("a resume addresses exactly one workflow and run ID", async ({ app }) => {
      const waits = { decision: payload };
      const first = workflow({ waits, async handler(ctx) { return ctx.wait("decision"); } });
      const second = workflow({ waits, async handler(ctx) { return ctx.wait("decision"); } });
      const startFirst = launch(first);
      const startSecond = launch(second);
      const send = resume(first);
      await inTest(app({ approvals: { first, second, startFirst, startSecond, send } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(startFirst, "shared");
        await caller.run(startFirst, "other");
        await caller.run(startSecond, "shared");
        await t.jobs.drain();
        expect(await caller.run(send, { id: "shared", value: "yes" })).toBe("resumed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(first, "shared")).toMatchObject({ status: "done", output: { value: "yes" } });
        expect(await t.registry.workflows.get(first, "other")).toMatchObject({ status: "waiting", waitingFor: "decision" });
        expect(await t.registry.workflows.get(second, "shared")).toMatchObject({ status: "waiting", waitingFor: "decision" });
      });
    });

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/dbos.test.ts#L196-L216
    check("takes FIFO values once per occurrence and before a zero timeout", async ({ app }) => {
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        await ctx.sleep({ delay: 1_000 });
        const first = await ctx.wait("decision", { timeout: 0 });
        const second = await ctx.wait("decision");
        const third = await ctx.wait("decision");
        const fourth = await ctx.wait("decision", { timeout: 1_000 });
        return [first, second, third, fourth];
      } });
      const start = launch(wf);
      const send = resume(wf);
      await inTest(app({ approvals: { wf, start, send } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await t.jobs.drain();
        for (const value of ["first", "same", "same"]) expect(await caller.run(send, { value })).toBe("kept");
        await t.jobs.drain({ until: at(1) });
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ waitingFor: "decision", deadline: at(2).toISOString() });
        await t.jobs.drain({ until: at(2) });
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          output: [{ value: "first" }, { value: "same" }, { value: "same" }, null],
        });
      });
    });

    // https://github.com/laravel/rust-framework/blob/e67594d1f2f941b69cd873c1f20aee96cce907c7/tests/workflows.rs#L1412-L1442
    check("only committed early resumes can become workflow input", async ({ app }) => {
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        const first = await ctx.wait("decision", { timeout: 0 });
        const second = await ctx.wait("decision", { timeout: 0 });
        return [first, second];
      } });
      const start = launch(wf);
      const send = resume(wf);
      const abort = mutation({ async handler(ctx) {
        await ctx.run(send, { value: "rolled back" });
        throw new Error("rollback resume");
      } });
      await inTest(app({ approvals: { wf, start, send, abort } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await expect(caller.run(abort)).rejects.toThrow("rollback resume");
        expect(await caller.run(send, { value: "committed" })).toBe("kept");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: [{ value: "committed" }, null] });
      });
    });

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L345-L363
    check("rejects invalid values before changing an open wait", async ({ app }) => {
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) { return ctx.wait("decision"); } });
      const start = launch(wf);
      const send = resume(wf);
      class Answer { value = "valid"; }
      const invalid = mutation({ input: z.boolean(), async handler(ctx, classValue) {
        return ctx.resume(wf, "x", { wait: "decision", value: classValue ? new Answer() : ({ value: 3 } as never) });
      } });
      await inTest(app({ approvals: { wf, start, send, invalid } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await t.jobs.drain();
        const before = await t.registry.workflows.get(wf, "x");
        await expect(caller.run(invalid, true)).rejects.toThrow(/plain data.*Answer/i);
        await expect(caller.run(invalid, false)).rejects.toThrow(/value|input|payload/i);
        expect(await t.registry.workflows.get(wf, "x")).toEqual(before);
        expect(await caller.run(send, { value: "valid" })).toBe("resumed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: { value: "valid" } });
      });
    });

    // https://github.com/cloudflare/workers-sdk/blob/1cbe8475d29f83c91099b04ff8fafa5cfa5aa5b8/packages/workflows-shared/tests/engine.test.ts#L482-L583
    both("committed early resumes survive late delivery and equal or late resumes feed the next occurrence", async ({ app }) => {
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        const first = await ctx.wait("decision", { timeout: 2_007 });
        const second = await ctx.wait("decision", { timeout: 2_000 });
        return [first, second];
      } });
      const start = launch(wf);
      const send = resume(wf);
      await inTest(app({ approvals: { wf, start, send } }), async (t, clock) => {
        const caller = t.as(scope);
        for (const id of ["early", "equal", "late", "settled"]) await caller.run(start, id);
        await t.jobs.drain();
        clock(2.006);
        expect(await caller.run(send, { id: "early", value: "early" })).toBe("resumed");
        clock(2.007);
        expect(await caller.run(send, { id: "equal", value: "equal" })).toBe("kept");
        clock(2.008);
        expect(await caller.run(send, { id: "late", value: "late" })).toBe("kept");
        await t.jobs.drain();
        expect(await caller.run(send, { id: "settled", value: "settled" })).toBe("resumed");
        await t.jobs.drain({ until: at(10) });
        expect(await t.registry.workflows.get(wf, "early")).toMatchObject({ output: [{ value: "early" }, null] });
        for (const id of ["equal", "late", "settled"])
          expect(await t.registry.workflows.get(wf, id)).toMatchObject({ output: [null, { value: id }] });
      });
    });

    // https://github.com/laravel/rust-framework/blob/e67594d1f2f941b69cd873c1f20aee96cce907c7/tests/workflows.rs#L1412-L1442
    check("rolling back cancellation preserves the open wait and a kept value", async ({ app }) => {
      const wf = workflow({ waits: { decision: payload, extra: payload }, async handler(ctx) {
        return [await ctx.wait("decision"), await ctx.wait("extra")];
      } });
      const start = launch(wf);
      const send = resume(wf);
      const keep = mutation({ async handler(ctx) {
        return ctx.resume(wf, "x", { wait: "extra", value: { value: "kept" } });
      } });
      const abort = mutation({ async handler(ctx) {
        if (!await ctx.cancel(wf, "x")) throw new Error("cancel should succeed");
        throw new Error("rollback cancellation");
      } });
      await inTest(app({ approvals: { wf, start, send, keep, abort } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await t.jobs.drain();
        expect(await caller.run(keep)).toBe("kept");
        await expect(caller.run(abort)).rejects.toThrow("rollback cancellation");
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting", waitingFor: "decision" });
        expect(await caller.run(send, { value: "answer" })).toBe("resumed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: [{ value: "answer" }, { value: "kept" }] });
      });
    });

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L507-L529
    check("cancellation clears sleeping runs and open waits without admitting later work", async ({ app }) => {
      let continued = 0;
      const wf = workflow({
        input: z.boolean(), waits: { decision: payload },
        async handler(ctx, sleeping) {
          if (sleeping) await ctx.sleep({ delay: 10_000 });
          else await ctx.wait("decision", { timeout: 10_000 });
          continued++;
        },
      });
      const start = mutation({ input: z.boolean(), async handler(ctx, sleeping) {
        return ctx.start(wf, sleeping, { runId: String(sleeping) });
      } });
      const send = resume(wf);
      await inTest(app({ approvals: { wf, start, send } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start, true);
        await caller.run(start, false);
        await t.jobs.drain();
        for (const id of ["true", "false"]) {
          expect(await t.registry.workflows.cancel(wf, id)).toBe(true);
          expect(await t.registry.workflows.cancel(wf, id)).toBe(false);
        }
        expect(await caller.run(send, { id: "false", value: "late" })).toBe("finished");
        await t.jobs.drain({ until: at(11) });
        expect(continued).toBe(0);
        for (const id of ["true", "false"])
          expect(await t.registry.workflows.get(wf, id)).toMatchObject({ status: "cancelled" });
      });
    });

    check("a turn cannot dispatch a private function even when its name matches an exported function", async ({ app }) => {
      let calls = 0;
      const privateFn = query({ id: "registered", async handler() { calls++; } });
      const registered = query({ async handler() { calls++; } });
      const wf = workflow({ async handler(ctx) { await ctx.run(privateFn); } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, registered } }), async (t) => {
        await t.as(scope).run(start);
        await expect(t.jobs.drain()).rejects.toThrow(/register|export/i);
        expect(calls).toBe(0);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "failed" });
      });
    });

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L118-L132
    check("step retries respect backoff and exhaustion and replay earlier success", async ({ app }) => {
      let prefix = 0;
      const calls: number[] = [];
      const earlier = query({ async handler() { return ++prefix; } });
      const attempt = action({ async handler(ctx) {
        calls.push(ctx.now().getTime());
        throw new Error(`attempt ${calls.length}`);
      } });
      const wf = workflow({ async handler(ctx) {
        await ctx.run(earlier);
        return ctx.run(attempt, undefined, { attempts: 3 });
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, earlier, attempt } }, { adapter: target.databaseQueue({ backoff: (n) => n * 1000 }) }),
        async (t) => {
          await t.as(scope).run(start);
          await t.jobs.drain({ until: at(0.999) });
          expect(calls).toEqual([+at(0)]);
          await t.jobs.drain({ until: at(2.999) });
          expect(calls).toEqual([+at(0), +at(1)]);
          await expect(t.jobs.drain({ until: at(3) })).rejects.toThrow("attempt 3");
          await t.jobs.drain({ until: at(90) });
          expect(calls).toEqual([+at(0), +at(1), +at(3)]);
          expect(prefix).toBe(1);
          expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
            status: "failed", error: { reason: "threw", message: "attempt 3", step: "approvals.attempt#1" },
          });
        });
    });

    check("retry reopens the uncaught step and consumes values kept during failure", async ({ app }) => {
      const expected = error({ details: payload });
      let successful = 0;
      let caught = 0;
      let failing = true;
      const prefix = query({ async handler() { return ++successful; } });
      const rejected = query({ async handler(ctx) { caught++; throw ctx.error(expected, { value: "caught" }); } });
      const fixes = action({ async handler() { if (failing) throw new Error("broken"); } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        await ctx.run(prefix);
        try {
          await ctx.run(rejected);
        } catch (e) {
          if (!expected.is(e) || e.details.value !== "caught") throw e;
        }
        await ctx.run(fixes);
        return ctx.wait("decision");
      } });
      const start = launch(wf);
      const send = resume(wf);
      await inTest(app({ approvals: { expected, prefix, rejected, fixes, wf, start, send } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(start);
        await expect(t.jobs.drain()).rejects.toThrow("broken");
        expect(await t.registry.workflows.prune({ before: at(1) })).toBe(0);
        expect(await caller.run(send, { value: "during failure" })).toBe("kept");
        failing = false;
        expect(await t.registry.workflows.retry(wf, "x")).toBe(true);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: { value: "during failure" }, status: "done" });
        expect([successful, caught]).toEqual([1, 1]);
      });
    });

    // https://github.com/get-convex/workflow/blob/70b88be23429aad822bc1c4284c3b225e1a468f5/src/client/stepContext.test.ts#L421-L485
    check("diverged input cannot dispatch and a corrected replay retains the settled result", async ({ app }) => {
      let input = "old";
      let calls = 0;
      const step = action({ input: z.string(), async handler(_ctx, value) { calls++; return value; } });
      const wf = workflow({ async handler(ctx) {
        const first = await ctx.run(step, input);
        await ctx.sleep({ delay: 1_000 });
        return first;
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, step } }), async (t, clock) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        input = "new";
        clock(1);
        await expect(t.jobs.drain()).rejects.toThrow(/input|diverg/i);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ error: { reason: "diverged", step: "approvals.step#1" } });
        expect(calls).toBe(1);
        input = "old";
        expect(await t.registry.workflows.retry(wf, "x")).toBe(true);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: "old" });
        expect(calls).toBe(1);
      });
    });

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/packages/drizzle-datasource/tests/datasource.test.ts#L305-L342
    both("a wrapper failure after commit cannot override the recorded result or repeat the effect", async ({ app, effect, effects, query: sql }) => {
      const write = mutation({ async handler(ctx) { await effect("once", ctx.db); return "recorded"; } });
      const wf = workflow({ async handler(ctx) {
        const value = await ctx.run(write, undefined, { attempts: 2 });
        await ctx.sleep({ delay: 1_000 });
        return value;
      } });
      const start = launch(wf);
      let testDb: unknown;
      let committed: Record<string, unknown>[] = [];
      const wrap: AppOptions["wrap"] = async (call, next) => {
        const result = await next();
        if (call.id === "approvals.write") {
          committed = await sql("select step, status from logic_workflow_steps where kind = 'mutation'", [], testDb);
          throw new Error("lost acknowledgement");
        }
        return result;
      };
      await inTest(app({ approvals: { wf, start, write } }, { wrap }), async (t) => {
        testDb = t.db;
        await t.as(scope).run(start);
        await t.jobs.drain({ until: at(10) });
        expect(await effects(t.db)).toEqual(["once"]);
        expect(committed).toEqual([{ step: "approvals.write#1", status: "done" }]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: "recorded", status: "done" });
      });
    });

    check("nested self-cancellation commits business effects and ends the turn", async ({ app, effect, effects }) => {
      const wf = workflow({ async handler(ctx) {
        await ctx.run(write, ctx.workflow.runId);
        throw new Error("continued after self cancel");
      } });
      const cancel = mutation({ input: z.string(), async handler(ctx, runId): Promise<boolean> {
        return ctx.cancel(wf, runId);
      } });
      const write = mutation({ input: z.string(), async handler(ctx, runId) {
        await effect("committed", ctx.db);
        expect(await ctx.run(cancel, runId)).toBe(true);
        expect(await ctx.run(cancel, runId)).toBe(false);
        return "recorded";
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, write, cancel } }), async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        expect(await effects(t.db)).toEqual(["committed"]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "cancelled" });
      });
    });

    // https://github.com/laravel/go-framework/blob/dd3169b0f6b76af4b5de96b4a7ca2f7c3ba928a8/workflows_test.go#L1454-L1501
    check("cancelling an action turn fences both successful and failing late outcomes", async ({ app, query: sql, param, time }) => {
      let entered = Promise.withResolvers<void>();
      let release = Promise.withResolvers<void>();
      const aborted: (boolean | undefined)[] = [];
      const remote = action({ input: z.boolean(), async handler(ctx, fails) {
        entered.resolve();
        await release.promise;
        aborted.push(ctx.signal?.aborted);
        if (fails) throw new Error("late failure");
        return "late success";
      } });
      const wf = workflow({ input: z.boolean(), async handler(ctx, fails) {
        await ctx.run(remote, fails, { attempts: 2 });
        throw new Error("continued after cancellation");
      } });
      const start = mutation({ input: z.boolean(), async handler(ctx, fails) {
        return ctx.start(wf, fails, { runId: String(fails) });
      } });
      await inTest(app({ approvals: { wf, start, remote } }, { adapter: target.databaseQueue({ lease: 90 }) }), async (t) => {
        for (const fails of [false, true]) {
          entered = Promise.withResolvers<void>();
          release = Promise.withResolvers<void>();
          const runId = String(fails);
          await t.as(scope).run(start, fails);
          const running = t.jobs.drain();
          try {
            await Promise.race([entered.promise, running]);
            // Past the 15-minute extension cap, a cancel still reaches the action.
            await sql(`update logic_workflow_runs set claimed_at = ${time(1)} where run_id = ${param(2)}`, [+at(-901), runId], t.db);
            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(await t.registry.workflows.cancel(wf, runId)).toBe(true);
            await running;
          } finally {
            release.resolve();
            await running;
          }
          expect(await t.registry.workflows.get(wf, runId)).toMatchObject({ status: "cancelled" });
        }
        await t.jobs.drain({ until: at(90) });
        expect(aborted).toEqual([true, true]);
      });
    });

    check("an unresolved action prevents completion or replacement work after the handler changes", async ({ app, query: sql, param, time }) => {
      let sideEffects = 0;
      const replacement = mutation({ async handler() { sideEffects++; } });
      const original = action({ async handler() { sideEffects++; } });
      const wf = workflow({ async handler(ctx) {
        if (ctx.workflow.runId === "removed") return "would complete";
        if (ctx.workflow.runId === "exhausted") await ctx.run(original, undefined, { step: "original" });
        else await ctx.run(replacement, undefined, { step: "renamed" });
        await ctx.sleep({ delay: 0 });
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, original, replacement } }), async (t) => {
        for (const runId of ["removed", "renamed", "exhausted"]) {
          await t.as(scope).run(start, runId);
          await sql(`update logic_workflow_runs set status = 'running', receipt = 'interrupted', claimed_at = ${time(1)}
                     where run_id = ${param(2)}`, [+at(-300), runId], t.db);
          await sql(
            `insert into logic_workflow_steps (workflow,run_id,step,kind,fn,status,attempts,max_attempts,step_id,created_at)
             values ('approvals.wf',${param(1)},'original#1','action','approvals.original','in_flight',1,${param(2)},${param(3)},${time(4)})`,
            [runId, runId === "exhausted" ? 1 : 2, "old-provider-key", +at(-300)], t.db,
          );
          await expect(t.jobs.drain()).rejects.toThrow(/original/);
          expect(await t.registry.workflows.get(wf, runId)).toMatchObject({
            status: "failed", error: { reason: "unknownOutcome", step: "original#1" },
          });
        }
        expect(sideEffects).toBe(0);
      });
    });

    both("a recovered action uses the input waiver supplied when ctx.run was called", async ({ app, query: sql, param, time }) => {
      const providerKeys: (string | undefined)[] = [];
      const charge = action({ input: z.string(), async handler(ctx) { providerKeys.push(ctx.stepId); } });
      let fixed = false;
      let prefixes = 0;
      const prefix = query({ async handler() { prefixes++; } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        await ctx.run(prefix);
        await ctx.sleep({ delay: 1_000 });
        const options: { unstableInput?: true } = fixed ? { unstableInput: true } : {};
        const pending = ctx.run(charge, "changed", options);
        options.unstableInput = true;
        await pending;
        return ctx.wait("decision");
      } });
      const start = launch(wf);
      const send = resume(wf);
      await inTest(app({ approvals: { wf, start, charge, prefix, send } }), async (t, clock) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        await sql(`update logic_workflow_runs set status = 'running', receipt = 'interrupted', claimed_at = ${time(1)} where run_id = 'x'`, [+at(-1)], t.db);
        await sql(`insert into logic_workflow_steps
          (workflow,run_id,step,kind,fn,status,attempts,max_attempts,step_id,reservation_receipt,input_hash,created_at)
          values ('approvals.wf','x','approvals.charge#1','action','approvals.charge','in_flight',1,2,'old-key','interrupted',${param(1)},${time(2)})`,
          [JSON.stringify("original"), +at(-1)], t.db);
        clock(1);
        await expect(t.jobs.drain()).rejects.toThrow(/charge#1.*unknown/);
        expect(providerKeys).toEqual([]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "failed", error: { reason: "unknownOutcome" } });
        await sql("update logic_workflow_steps set attempts = max_attempts where status = 'in_flight'", [], t.db);
        expect(await t.as(scope).run(send, { value: "kept" })).toBe("kept");
        fixed = true;
        expect(await t.registry.workflows.retry(wf, "x")).toBe(true);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: { value: "kept" } });
        expect(providerKeys).toEqual(["old-key"]);
        expect(prefixes).toBe(1);
      });
    });

    check("a throwing listener filter rolls back a mutation step and records its failure", async ({ app, effect, effects, query: sql }) => {
      const changed = event({ payload });
      const filtered = listener({
        event: () => changed,
        when() { throw new Error("listener filter failed"); },
        async handler() {},
      });
      const write = mutation({ async handler(ctx) {
        await effect("rolled back", ctx.db);
        ctx.emit(changed, { value: "change" });
      } });
      const wf = workflow({ async handler(ctx) { await ctx.run(write); } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, write, changed, filtered } }), async (t) => {
        await t.as(scope).run(start);
        await expect(t.jobs.drain()).rejects.toThrow("listener filter failed");
        expect(await effects(t.db)).toEqual([]);
        expect(await sql("select step, status from logic_workflow_steps", [], t.db)).toEqual([
          { step: "approvals.write#1", status: "error" },
        ]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "failed", error: { reason: "threw", step: "approvals.write#1" },
        });
      });
    });

    check("concurrent calls latch misuse even during registration and option evaluation", async ({ app, effect, effects }) => {
      const writeA = mutation({ async handler(ctx) { await effect("a", ctx.db); } });
      const writeB = mutation({ async handler(ctx) { await effect("b", ctx.db); } });
      const privateQuery = query({ async handler() { throw new Error("private query ran"); } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        if (ctx.workflow.runId === "getter")
          return ctx.run(writeB, undefined, { get step() { void ctx.run(writeA); return "b"; } });
        const pending = ctx.run(writeA);
        try {
          switch (ctx.workflow.runId) {
            case "delay":
              void ctx.sleep({ get delay(): number { throw new Error("delay getter ran"); } });
              break;
            case "timeout":
              void ctx.wait("decision", { get timeout(): number { throw new Error("timeout getter ran"); } });
              break;
            default:
              void ctx.run(privateQuery);
          }
        } catch {}
        return pending;
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, writeA, writeB } }), async (t) => {
        for (const runId of ["unregistered", "getter", "delay", "timeout"]) {
          await t.as(scope).run(start, runId);
          await expect(t.jobs.drain()).rejects.toThrow(/await each durable call/i);
          expect(await t.registry.workflows.get(wf, runId)).toMatchObject({ status: "failed", error: { reason: "misuse" } });
        }
        expect(await effects(t.db)).not.toContain("b");
      });
    });

    check("a pathless validation issue keeps its AppError through the journal", async ({ app }) => {
      const rejected = query({
        input: { "~standard": { version: 1, vendor: "test", validate: () => ({ issues: [{ message: "root issue" }] }) } },
        async handler() { throw new Error("validation did not run"); },
      });
      const wf = workflow({ async handler(ctx) {
        try { await ctx.run(rejected); } catch (error) {
          if (!(error instanceof AppError)) throw error;
          await ctx.sleep({ delay: 0 });
          return { code: error.code, details: error.details };
        }
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, rejected } }), async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "done", output: { code: "approvals.rejected.invalidInput", details: { issues: [{ message: "root issue" }] } },
        });
      });
    });

    check("a rolled-back self-cancellation leaves the next mutation attempt free to cancel", async ({ app, effect, effects }) => {
      const cancelled: boolean[] = [];
      const wf = workflow({ async handler(ctx) {
        await ctx.run(write, ctx.workflow.runId, { attempts: 2 });
        throw new Error("continued after cancellation");
      } });
      const write = mutation({ input: z.string(), async handler(ctx, runId) {
        cancelled.push(await ctx.cancel(wf, runId));
        await effect("cancelled", ctx.db);
        if (cancelled.length === 1) throw new Error("roll back the first cancellation");
      } });
      const start = launch(wf);
      const registry = app({ approvals: { wf, start, write } }, { adapter: target.databaseQueue({ backoff: () => 1_000 }) });
      await inTest(registry, async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain();
        expect(cancelled).toEqual([true]);
        expect(await effects(t.db)).toEqual([]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        await t.jobs.drain({ until: at(1) });
        expect(cancelled).toEqual([true, true]);
        expect(await effects(t.db)).toEqual(["cancelled"]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "cancelled" });
      });
    });

    check("an unfrozen drain runs newly scheduled immediate jobs and zero sleeps at its cutoff", async ({ app }) => {
      const seen: number[] = [];
      const ordinary = action({ async handler(ctx) { seen.push(+ctx.now()); } });
      const schedule = mutation({ async handler(ctx) {
        seen.push(+ctx.now());
        ctx.schedule(ordinary, undefined, { delay: 0 });
      } });
      const wf = workflow({ async handler(ctx) {
        await ctx.run(schedule);
        await ctx.sleep({ delay: 0 });
        return "complete";
      } });
      const start = launch(wf);
      let now = +at(0);
      const t = createTestRegistry(app({ approvals: { wf, start, schedule, ordinary } }), {
        jobs: "manual", now: () => new Date(++now),
      });
      await t.begin();
      try {
        await t.as(scope).run(start);
        await t.jobs.drain();
        expect(seen).toEqual([now, now]);
        expect(t.jobs.scheduled).toEqual([]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: "complete" });
      } finally {
        await t.rollback();
      }
    });

    both("prune uses a strict cutoff and removes the journal and inbox before a run ID is reused", async ({ database, query: sql }) => {
      const remote = action({ async handler(ctx) { return ctx.stepId; } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) { return ctx.run(remote); } });
      const start = launch(wf);
      const send = resume(wf);
      const registry = workflowApp({
        ...database,
        nest: (tx) => ({ ...database.nest!(tx), query: checkedQuery }),
        query: checkedQuery,
      }, target.databaseQueue(), { approvals: { wf, start, send, remote } });
      function checkedQuery(client: unknown, statement: string, params: unknown[]) {
        if (target.dialect === "sqlite" && /DELETE FROM logic_workflow/.test(statement)) {
          const raw = (client as { $client: import("node:sqlite").DatabaseSync }).$client;
          if (!raw.prepare(statement).columns().length) throw new Error("This statement does not return data");
        }
        return database.query(client, statement, params);
      }
      await inTest(registry, async (t, clock) => {
        const caller = t.as(scope);
        await caller.run(start);
        expect(await caller.run(send, { value: "kept" })).toBe("kept");
        await t.jobs.drain();
        const first = await t.registry.workflows.get(wf, "x");
        expect(first?.status).toBe("done");
        await expect(t.registry.workflows.prune({ before: new Date(NaN) })).rejects.toThrow(/needs a valid date/);
        expect(await t.registry.workflows.prune({ before: at(0) })).toBe(0);
        await caller.run(start, "cancel");
        expect(await caller.run(send, { id: "cancel", value: "kept" })).toBe("kept");
        expect(await t.registry.workflows.cancel(wf, "cancel")).toBe(true);
        expect(await t.registry.workflows.retry(wf, "cancel")).toBe(false);
        clock(1);
        expect(await t.registry.workflows.prune({ before: at(1) })).toBe(2);
        for (const table of ["runs", "steps", "inbox"])
          expect(await sql(`select run_id from logic_workflow_${table}`, [], t.db)).toEqual([]);
        expect(await caller.run(start)).toEqual({ runId: "x", existing: false });
        await t.jobs.drain();
        const reused = await t.registry.workflows.get(wf, "x");
        expect(reused).toMatchObject({ status: "done", output: expect.any(String) });
        expect(reused?.status === "done" && reused.output).not.toBe(first?.status === "done" && first.output);
      });
    });

    check("unencodable workflow output fails without retrying a recorded step", async ({ app }) => {
      let calls = 0;
      const read = query({ async handler() { return ++calls; } });
      let output: unknown = new Date(0);
      const wf = workflow({ async handler(ctx) { return { value: await ctx.run(read), output }; } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, read } }), async (t) => {
        await t.as(scope).run(start);
        await expect(t.jobs.drain()).rejects.toThrow(/output.*Date/);
        const run = await t.registry.workflows.get(wf, "x");
        expect(run).toMatchObject({ status: "failed", error: { reason: "threw" } });
        expect(run?.status === "failed" && run.error.step).toBeUndefined();
        output = null;
        expect(await t.registry.workflows.retry(wf, "x")).toBe(true);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: { value: 1, output: null } });
        expect(calls).toBe(1);
      });
    });

    check("the journal limit permits replay of 1,000 entries and refuses the next step", async ({ app }) => {
      let calls = 0;
      const next = query({ async handler() { return ++calls; } });
      let size = 1001;
      const wf = workflow({ async handler(ctx) {
        for (let i = 0; i < size; i++) await ctx.run(next);
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, next } }), async (t) => {
        await t.as(scope).run(start);
        await expect(t.jobs.drain()).rejects.toThrow(/1,000 steps/);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ error: { reason: "limit" } });
        expect(calls).toBe(1000);
        size = 1000;
        expect(await t.registry.workflows.retry(wf, "x")).toBe(true);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done" });
        expect(calls).toBe(1000);
      });
    }, 20_000);

    check("misuse wins over backoff when a detached action fails retryably", async ({ app }) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let called = 0;
      const remote = action({ async handler() {
        called++;
        entered.resolve();
        await release.promise;
        throw new Error("retryable");
      } });
      const wf = workflow({ async handler(ctx) {
        void ctx.run(remote, undefined, { attempts: 2 }).catch(() => {});
        await entered.promise;
        return false;
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, remote } }), async (t) => {
        await t.as(scope).run(start);
        const draining = t.jobs.drain();
        await Promise.race([entered.promise, draining]);
        release.resolve();
        await expect(draining).rejects.toThrow(/misuse|await|outstanding/i);
        await t.jobs.drain({ until: at(30) });
        expect(called).toBe(1);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ error: { reason: "misuse" } });
      });
    });

    for (const kind of ["sleep", "backoff"] as const) {
      check(`misuse latched during the ${kind} deadline calculation rolls back the release`, async ({ database, query: sql }) => {
        const entered = Promise.withResolvers<void>();
        const released = Promise.withResolvers<void>();
        const duration = target.databaseQueue().workflows.statements.addDelay;
        const broken = action({ async handler() { throw new Error("try again"); } });
        const wf = workflow({ async handler(ctx) {
          const pending = kind === "sleep" ? ctx.sleep({ delay: 2_000 }) : ctx.run(broken, undefined, { attempts: 2 });
          await entered.promise;
          void ctx.sleep({ delay: 1_000 });
          released.resolve();
          await pending;
        } });
        const start = launch(wf);
        const app = workflowApp({
          ...database,
          async query(client, statement, params) {
            if (statement === duration && params[1] === "2000") {
              entered.resolve();
              await released.promise;
            }
            return database.query(client, statement, params);
          },
        }, target.outbox(dropSignals(), { backoff: () => 2_000 }), { approvals: { wf, start, broken } }, { onError() {} });
        await app.as(scope).run(start);
        await app.jobs.run({ kind: "workflow", id: "wake", workflow: "approvals.wf", runId: "x", queue: "default", attempts: 1 });
        expect(await app.workflows.get(wf, "x")).toMatchObject({ status: "failed", error: { reason: "misuse" } });
        const rows = await sql("select kind,status,attempts from logic_workflow_steps");
        expect(rows).toEqual(kind === "sleep" ? [] : [{ kind: "action", status: "retry", attempts: 1 }]);
      });
    }

    both("first execution and replay preserve void, null, falsy values and an error-shaped success", async ({ app }) => {
      const values = [undefined, null, false, 0, "", { name: "Error", message: "successful", app: { code: "anything" } }];
      const read = query({ input: z.number(), async handler(_ctx, i) { return values[i]; } });
      const traces: unknown[][] = [];
      const wf = workflow({ async handler(ctx) {
        const results: unknown[] = [];
        for (let i = 0; i < values.length; i++) results.push(await ctx.run(read, i));
        traces.push(results);
        await ctx.sleep({ delay: 1_000 });
        return results[0];
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, read } }), async (t) => {
        await t.as(scope).run(start);
        await t.jobs.drain({ until: at(1) });
        expect(traces).toEqual([values, values]);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: undefined });
      });
    });

    check("lossy mutation results roll back and lossy transformed error details are refused", async ({ app, effect, effects }) => {
      const badDetails = error({ details: z.string().transform((value) => ({ date: new Date(value) })) });
      const write = mutation({ async handler(ctx) {
        await effect("not durable", ctx.db);
        return { nested: { absent: undefined } };
      } });
      const raises = action({ async handler(ctx) { throw ctx.error(badDetails, "2026-01-01"); } });
      const wf = workflow({ input: z.boolean(), async handler(ctx, isWrite) {
        if (isWrite) await ctx.run(write);
        else await ctx.run(raises);
      } });
      const start = mutation({ input: z.boolean(), async handler(ctx, isWrite) {
        return ctx.start(wf, isWrite, { runId: String(isWrite) });
      } });
      await inTest(app({ approvals: { wf, start, write, raises, badDetails } }), async (t) => {
        for (const [isWrite, path] of [[true, /nested.*absent/], [false, /date/]] as const) {
          await t.as(scope).run(start, isWrite);
          await expect(t.jobs.drain()).rejects.toThrow(path);
          expect(await t.registry.workflows.get(wf, String(isWrite))).toMatchObject({ status: "failed" });
        }
        expect(await effects(t.db)).toEqual([]);
      });
    });

    // https://github.com/dbos-inc/dbos-transact-ts/blob/4a401f39e95322513bb3cb855913a4798d4188e4/tests/recovery.test.ts#L229-L248
    check("resumer scope cannot replace the starter's scope, rebuilt from current data once per turn", async ({ app, effect, effects }) => {
      const roles = mutation({ input: z.string(), async handler(ctx, role) { await effect(role, ctx.db); } });
      const read = query({ authorize: ({ role }) => role === "writer", async handler(ctx) { return ctx.scope; } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        await ctx.wait("decision");
        return ctx.run(read);
      } });
      const start = launch(wf);
      const send = resume(wf);
      const loaded: string[] = [];
      const load = async ({ db }: any, saved: typeof scope) => {
        loaded.push(saved.who);
        return { ...saved, role: (await effects(db)).at(-1) as string ?? "reader" };
      };
      await inTest(app({ approvals: { wf, start, send, read, roles } }, { load }), async (t) => {
        const starter = { ...scope, org: undefined };
        await t.as(starter).run(start);
        await t.jobs.drain();
        const other = t.as({ who: "resumer", role: "owner" });
        await other.run(roles, "writer");
        await other.run(send, { value: "yes" });
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: { who: "starter", role: "writer" } });
        expect(loaded).toEqual(["starter", "starter"]);
      });
    });

    check("a run uses the explicit start scope through duplicate starts and resumes", async ({ app }) => {
      const system = { who: "worker", role: "system" };
      const read = query({ authorize: ({ role }) => role === "system", async handler(ctx) { return ctx.scope; } });
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        const before = await ctx.run(read);
        const decision = await ctx.wait("decision");
        return { before, after: await ctx.run(read), decision };
      } });
      const start = mutation({ input: z.boolean(), async handler(ctx, asSystem) {
        return ctx.start(wf, undefined, { runId: "x", scope: asSystem ? system : ctx.scope });
      } });
      const send = resume(wf);
      await inTest(app({ approvals: { wf, start, send, read } }), async (t) => {
        const member = t.as(scope);
        await expect(member.run(read)).rejects.toMatchObject({ kind: "forbidden" });
        expect(await member.run(start, true)).toEqual({ runId: "x", existing: false });
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting", waitingFor: "decision" });
        expect(await member.run(start, false)).toEqual({ runId: "x", existing: true });
        expect(await member.run(send, { value: "yes" })).toBe("resumed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          status: "done", output: { before: system, after: system, decision: { value: "yes" } },
        });
      });
    });

    check("the harness dispatches a registered step through stubs and action step IDs stay local", async ({ app }) => {
      const nested = action({ async handler(ctx) { return ctx.stepId; } });
      const remote = action({ async handler(ctx) {
        return { own: ctx.stepId ?? null, nested: (await ctx.run(nested)) ?? null };
      } });
      const wf = workflow({ async handler(ctx) { return ctx.run(remote); } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start, remote, nested } }), async (t) => {
        expect(await t.as(scope).run(remote)).toEqual({ own: null, nested: null });
        await t.as(scope).run(start);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ output: { own: expect.any(String), nested: null } });
        t.stub(remote, async () => ({ own: "stub", nested: null }));
        await t.as(scope).run(start, "stubbed");
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "stubbed")).toMatchObject({ output: { own: "stub", nested: null } });
      });
    });

    both("invalid sleep and wait times fail the run without a timer", async ({ app }) => {
      const invalid = [
        { delay: NaN }, { delay: Infinity }, { delay: -1 }, { delay: 1e20 }, { at: new Date(NaN) },
      ];
      const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
        const time = invalid[Number(ctx.workflow.runId)];
        if (time) await ctx.sleep(time);
        else await ctx.wait("decision", { timeout: NaN });
      } });
      const start = launch(wf);
      await inTest(app({ approvals: { wf, start } }), async (t) => {
        for (let i = 0; i <= invalid.length; i++) {
          const runId = String(i);
          await t.as(scope).run(start, runId);
          const call = i < invalid.length ? "ctx.sleep" : "ctx.wait";
          await expect(t.jobs.drain()).rejects.toThrow(`${call} needs`);
          expect(await t.registry.workflows.get(wf, runId)).toMatchObject({ status: "failed", error: { reason: "threw" } });
        }
      });
    });

    check("drain reselects newly due workflow work before a later scheduled cancellation", async ({ app }) => {
      const wf = workflow({ async handler(ctx) {
        await ctx.sleep({ delay: 1_000 });
        await ctx.sleep({ delay: 1_000 });
        return "finished at two";
      } });
      const start = launch(wf);
      const cancel = mutation({ async handler(ctx) { return ctx.cancel(wf, "x"); } });
      const scene = mutation({ async handler(ctx) {
        await ctx.run(start);
        ctx.schedule(cancel, undefined, { delay: 9_000 });
      } });
      await inTest(app({ approvals: { wf, start, cancel, scene } }), async (t) => {
        await t.as(scope).run(scene);
        await t.jobs.drain();
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
        await t.jobs.drain({ until: at(9) });
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({
          output: "finished at two", status: "done", finishedAt: at(2).toISOString(),
        });
      });
    });

    check("101 drain siblings succeed and the 101st generation is refused before dispatch", async ({ app }) => {
      let siblings = 0;
      let turns = 0;
      const sibling = action({ async handler() { siblings++; } });
      const turn = action({ async handler() { turns++; } });
      const wf = workflow({ async handler(ctx) {
        for (let i = 0; i < 100; i++) {
          await ctx.run(turn);
          await ctx.sleep({ delay: 1_000 });
        }
        await ctx.run(turn);
      } });
      const start = launch(wf);
      const schedule = mutation({ async handler(ctx) {
        for (let i = 0; i < 101; i++) ctx.schedule(sibling, undefined, { delay: 1_000 });
      } });
      await inTest(app({ approvals: { wf, start, sibling, turn, schedule } }), async (t) => {
        const caller = t.as(scope);
        await caller.run(schedule);
        await t.jobs.drain({ until: at(1) });
        expect(siblings).toBe(101);
        await caller.run(start);
        await expect(t.jobs.drain({ until: at(100) })).rejects.toThrow(/100[ -](rounds?|generations?)/i);
        expect(turns).toBe(100);
        expect(await t.registry.workflows.get(wf, "x")).toMatchObject({ status: "waiting" });
      });
    }, 25_000);
  });
}
