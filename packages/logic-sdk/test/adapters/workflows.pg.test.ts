import { workflowStore } from "../../src/adapters/stored-workflows.ts";
import { expect, test } from "bun:test";
import { z } from "zod";
import { databaseQueue, outbox } from "../../src/postgres.ts";
import { workflowRaceSuite } from "../conformance/workflow-races.suite.ts";
import { postgresConnections, watchTransactions, type Connections } from "../support/workflow-connections.ts";
import { at, define, dropSignals, expireLease, payload, scope, workflowApp, workflowDb, workflowTest } from "../support/workflows.ts";

const url = process.env.DATABASE_URL ?? "";
const { action, event, listener, mutation, workflow } = define;
workflowRaceSuite("Postgres workflow races on separate connections", { databaseQueue, outbox }, () => postgresConnections(url), Boolean(url));

function pgRace(title: string, run: (db: Connections) => Promise<void>) {
  if (!url) {
    test.skip(`workflow 3c: ${title}`, () => {});
    return;
  }
  workflowTest("3c", title, async () => {
    const db = await postgresConnections(url);
    try {
      await run(db);
    } finally {
      await db.close();
    }
  }, 20_000);
}

pgRace("a stale self-cancelling mutation rolls back and leaves the newer owner untouched", async (db) => {
  const a = db.connect();
  const b = db.connect();
  const env = workflowDb(b.database, "postgres");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const winnerEntered = Promise.withResolvers<void>();
  const winnerReleased = Promise.withResolvers<void>();
  let dispatched = 0;
  const child = workflow({ async handler() {} });
  const ordinary = action({ async handler() { throw new Error("stale scheduled action ran"); } });
  const wf = workflow({ async handler(ctx): Promise<string> {
    return ctx.run(write, ctx.workflow.runId);
  } });
  const write = mutation({ input: z.string(), async handler(ctx, runId) {
    if (++dispatched === 1) {
      await env.effect("stale effect", ctx.db);
      await ctx.start(child, undefined, { runId: "stale-child" });
      ctx.schedule(ordinary, undefined, { delay: 3600 });
      entered.resolve();
      await release.promise;
      await ctx.cancel(wf, { runId });
      return "stale";
    }
    winnerEntered.resolve();
    await winnerReleased.promise;
    await env.effect("winning effect", ctx.db);
    return "winner";
  } });
  const start = mutation({ async handler(ctx) { return ctx.start(wf, undefined, { runId: "x" }); } });
  const modules = { approvals: { wf, start, write, child, ordinary } };
  const original = workflowApp(a.database, outbox(dropSignals(), { lease: 3600 }), modules);
  const current = workflowApp(b.database, outbox(dropSignals(), { lease: 3600 }), modules);
  try {
    await original.as(scope).run(start);
    const interrupted = original.jobs.sweep({ limit: 1 });
    let winning: ReturnType<typeof current.jobs.sweep> | undefined;
    try {
      await Promise.race([entered.promise, interrupted]);
      await expireLease(env, "x");
      winning = current.jobs.sweep({ limit: 1 });
      await Promise.race([winnerEntered.promise, winning]);
      release.resolve();
      await interrupted;
      expect(await original.workflows.get(wf, { runId: "x" })).toMatchObject({ status: "running" });
    } finally {
      release.resolve();
      winnerReleased.resolve();
      await Promise.all([interrupted, winning]);
    }
    expect(dispatched).toBe(2);
    expect(await env.effects()).toEqual(["winning effect"]);
    expect(await current.workflows.get(child, { runId: "stale-child" })).toBeNull();
    expect(await env.jobRows()).toEqual([]);
    expect(await current.workflows.get(wf, { runId: "x" })).toMatchObject({ status: "done", output: "winner" });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

for (const [name, microseconds, expected, stepStatus] of [
  ["a blocked resume samples the clock supplier only after locking the run", 0, "kept", "open"],
  ["a resume a microsecond before the deadline answers the open wait", 1, "resumed", "done"],
] as const) {
  pgRace(name, async (db) => {
    const holder = db.connect();
    const sender = db.connect();
    const env = workflowDb(holder.database, "postgres");
    const remote = workflowDb(sender.database, "postgres");
    try {
      const store = workflowStore(sender.database, databaseQueue().workflows);
      const key = { workflow: "approvals.ask", runId: "timed" };
      const pid = (await remote.query("select pg_backend_pid() as pid"))[0]?.pid;
      const deadline = +at(2);
      let now = +at(1);
      const samples: number[] = [];
      const clock = () => { samples.push(now); return now; };
      await env.query(
        `insert into logic_workflow_runs (workflow,run_id,status,scope,depth,waiting_for,wait_step,available_at,deadline,created_at)
         values ($1,$2,'waiting','{}',1,'decision','decision#1',
           ${env.time(3)} + $4 * interval '1 microsecond',${env.time(3)} + $4 * interval '1 microsecond',${env.time(5)})`,
        [key.workflow, key.runId, deadline, microseconds, +at(0)],
      );
      await env.query(
        `insert into logic_workflow_steps (workflow,run_id,step,kind,wait,status,attempts,max_attempts,created_at)
         values ($1,$2,'decision#1','wait','decision','open',0,0,${env.time(3)})`,
        [key.workflow, key.runId, +at(0)],
      );
      let resuming: ReturnType<typeof store.resume> | undefined;
      await holder.database.transaction(async (tx) => {
        await env.query("select run_id from logic_workflow_runs where run_id = $1 for update", [key.runId], tx);
        resuming = sender.database.transaction((db) => store.resume({ db }, key, "decision", { value: "late" }, clock));
        void resuming.catch(() => {});
        let blocked = false;
        for (let i = 0; i < 100 && !blocked; i++) {
          const [row] = await env.query("select cardinality(pg_blocking_pids($1)) as count", [pid], tx);
          blocked = Number(row?.count) > 0;
        }
        expect(blocked).toBe(true);
        now = deadline;
      });
      expect(await resuming).toBe(expected);
      expect(samples).toEqual([deadline]);
      expect(await env.query("select status from logic_workflow_steps")).toEqual([{ status: stepStatus }]);
    } finally {
      await Promise.all([holder.close(), sender.close()]);
    }
  });
}

pgRace("workflow ordering and timestamps survive a DST fold and a non-ISO DateStyle", async (db) => {
  const { database, close } = db.connect();
  const { query } = workflowDb(database, "postgres");
  try {
    await query("set time zone 'America/New_York'");
    await query(`insert into logic_workflow_runs (workflow,run_id,status,scope,depth,created_at,available_at) values
      ('approvals.wf','older','waiting','{}',1,'2026-11-01T04:00Z','2026-11-01T05:55Z'),
      ('approvals.wf','newer','waiting','{}',1,'2026-11-01T04:00Z','2026-11-01T06:05Z')`);
    const store = workflowStore(database, databaseQueue().workflows);
    const clock = () => Date.parse("2026-11-01T07:00Z");
    const claim = await database.transaction((db) => store.claim({ db }, undefined, clock));
    expect(claim).toMatchObject({ runId: "older" });
    if (!claim) throw new Error("workflow was not claimed");
    await query("set datestyle to 'SQL, DMY'");
    expect(await database.transaction((db) => store.loadReplay({ db }, claim))).toMatchObject({ createdAt: "2026-11-01T04:00:00.000Z" });
    expect(await database.transaction((db) => store.get({ db }, claim))).toMatchObject({ createdAt: "2026-11-01T04:00:00.000Z" });
  } finally {
    await close();
  }
});

pgRace("a blocked completion samples the clock after obtaining the receipt lock", async (db) => {
  const holder = db.connect();
  const worker = db.connect();
  const env = workflowDb(holder.database, "postgres");
  try {
    const pid = (await workflowDb(worker.database, "postgres").query("select pg_backend_pid() as pid"))[0]?.pid;
    const run = { workflow: "approvals.wf", runId: "x", receipt: "receipt" };
    await env.query(`insert into logic_workflow_runs
      (workflow,run_id,status,scope,depth,created_at,claimed_at,available_at,receipt)
      values ($1,$2,'running','{}',1,${env.time(3)},${env.time(3)},${env.time(3)},$4)`,
      [run.workflow, run.runId, +at(0), run.receipt]);
    const store = workflowStore(worker.database, databaseQueue().workflows);
    let now = +at(0);
    const samples: number[] = [];
    const clock = () => { samples.push(now); return now; };
    let completion: ReturnType<typeof store.complete> | undefined;
    await holder.database.transaction(async (tx) => {
      await env.query("select run_id from logic_workflow_runs where run_id = $1 for update", [run.runId], tx);
      completion = worker.database.transaction((db) => store.complete({ db }, run, { output: undefined }, clock));
      void completion.catch(() => {});
      let blocked = false;
      for (let i = 0; i < 100 && !blocked; i++) {
        const [row] = await env.query("select cardinality(pg_blocking_pids($1)) as count", [pid], tx);
        blocked = Number(row?.count) > 0;
      }
      expect(blocked).toBe(true);
      now = +at(2);
    });
    expect(await completion).toBe(true);
    expect(samples).toEqual([+at(2)]);
    expect(await store.get({ db: worker.database.db }, run)).toMatchObject({ finishedAt: at(2).toISOString() });
  } finally {
    await Promise.all([holder.close(), worker.close()]);
  }
});

pgRace("a renewal that sees a released receipt waits for the failure acknowledgement", async (db) => {
  const { database, close } = db.connect();
  const { query } = workflowDb(database, "postgres");
  const committed = Promise.withResolvers<void>();
  const acknowledge = Promise.withResolvers<void>();
  const lostRenewal = Promise.withResolvers<void>();
  const terminals = new Set<unknown>();
  const losses = new Set<unknown>();
  const reports: { message: string; outcome: string | undefined }[] = [];
  const adapter = outbox(dropSignals(), { lease: 0.03 });
  const statements = adapter.workflows!.statements;
  const read = define.query({ async handler() { throw new Error("replacement ran"); } });
  const wf = workflow({ async handler(ctx) { await ctx.run(read); } });
  const registry = workflowApp({
    ...database,
    async query(client, text, params) {
      const rows = await database.query(client, text, params);
      if (text === statements.fail && rows.length) terminals.add(client);
      if (text === statements.extend && !rows.length) losses.add(client);
      return rows;
    },
    async transaction(run) {
      let terminal = false;
      let lost = false;
      const result = await database.transaction(async (client) => {
        const value = await run(client);
        terminal = terminals.delete(client);
        lost = losses.delete(client);
        return value;
      });
      if (terminal) {
        committed.resolve();
        await acknowledge.promise;
      }
      if (lost) lostRenewal.resolve();
      return result;
    },
  }, adapter, { approvals: { wf, read } }, {
    onError(error, info) { reports.push({ message: (error as Error).message, outcome: info.outcome }); },
  });
  try {
    await query(`insert into logic_workflow_runs (workflow,run_id,status,scope,depth,available_at,created_at)
      values ('approvals.wf','x','waiting','{}',1,'2026-01-01T00:00Z','2026-01-01T00:00Z')`);
    await query(`insert into logic_workflow_steps
      (workflow,run_id,step,kind,fn,status,attempts,max_attempts,step_id,reservation_receipt,created_at)
      values ('approvals.wf','x','charge#1','action','approvals.charge','in_flight',1,2,'old-key','interrupted','2026-01-01T00:00Z')`);
    let returned = false;
    const turning = registry.jobs.run({ kind: "workflow", id: "wake", workflow: "approvals.wf", runId: "x", queue: "default", attempts: 1 })
      .then((outcome) => { returned = true; return outcome; });
    try {
      await Promise.race([committed.promise, turning]);
      expect(await registry.workflows.get(wf, { runId: "x" })).toMatchObject({ status: "failed", error: { reason: "unknownOutcome" } });
      await Promise.race([lostRenewal.promise, turning]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(returned).toBe(false);
    } finally {
      acknowledge.resolve();
      await turning;
    }
    expect(reports).toEqual([{ message: "The outcome of action charge#1 is unknown.", outcome: "failed" }]);
  } finally {
    await close();
  }
});

pgRace("a caught workflow deadlock survives the transaction aborted error and retries", async (db) => {
  const connection = db.connect();
  const env = workflowDb(connection.database, "postgres");
  let injected = false;
  let attempts = 0;
  try {
    const wf = workflow({ async handler() {} });
    const start = mutation({ async handler(ctx) {
      attempts++;
      try {
        await ctx.start(wf, undefined, { runId: "once" });
      } catch {
        // The next write will report only the aborted transaction.
      }
      await env.effect("once", ctx.db);
    } });
    const app = workflowApp({
      ...connection.database,
      query(client, statement, params) {
        if (!injected && /insert into logic_workflow_runs/i.test(statement)) {
          injected = true;
          return connection.database.query(client, `DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40P01', MESSAGE = 'fixture deadlock'; END $$`, []);
        }
        return connection.database.query(client, statement, params);
      },
    }, outbox(dropSignals()), { approvals: { wf, start } });
    await app.as(scope).run(start);
    expect(attempts).toBe(2);
    expect(await env.effects()).toEqual(["once"]);
    expect(await app.workflows.get(wf, { runId: "once" })).toMatchObject({ status: "waiting" });
  } finally {
    await connection.close();
  }
});

pgRace("several sweepers recover every third interrupted claim beside resumes, cancels and ordinary jobs", async (db) => {
  const connections = Array.from({ length: 6 }, () => db.connect());
  const control = connections[0]!.database;
  const env = workflowDb(control, "postgres");
  const killed = new Set<string>();
  let claimed = 0;
  let interrupts = 0;
  const ordinary: string[] = [];
  const incoming = event({ payload });
  const keyed = listener({ event: () => incoming, key: () => "key", async handler(_ctx, input) { ordinary.push(`key:${input.value}`); } });
  const unique = listener({ event: () => incoming, unique: () => "unique", async handler(_ctx, input) { ordinary.push(`unique:${input.value}`); } });
  const replaced = action({ async handler() { ordinary.push("replaced"); } });
  const write = mutation({ input: z.string(), async handler(ctx, runId) { await env.effect(runId, ctx.db); } });
  const wf = workflow({ waits: { decision: payload }, async handler(ctx) {
    await ctx.run(write, ctx.workflow.runId);
    return await ctx.wait("decision");
  } });
  const seed = mutation({ input: z.array(z.string()), async handler(ctx, ids) {
    for (const id of ids) await ctx.start(wf, undefined, { runId: id });
    for (const value of ["one", "two", "three"]) ctx.emit(incoming, { value });
    for (const delay of [1, 2]) ctx.schedule(replaced, undefined, { delay, replace: true });
  } });
  const resume = mutation({ input: z.string(), async handler(ctx, runId) {
    return ctx.resume(wf, { value: runId }, { runId, wait: "decision" });
  } });
  const modules = { approvals: { wf, write, seed, resume, replaced, incoming, keyed, unique } };
  const adapter = () => outbox(dropSignals(), { lease: 3600 });
  const controlApp = workflowApp(control, adapter(), modules);
  const ids = Array.from({ length: 18 }, (_, i) => `id-${String(i).padStart(2, "0")}`);
  const sweepers = connections.slice(1, 5).map(({ database }) => {
    const watched = watchTransactions(database, "postgres", {
      afterCommit({ claims }) {
        for (const claim of claims) {
          if (++claimed % 3 !== 0) continue;
          interrupts++;
          killed.add(String(claim.run_id));
          throw new Error("runner interrupted after claim");
        }
      },
    });
    return workflowApp(watched, adapter(), modules, { onError() {} });
  });
  const senders = workflowApp(connections[5]!.database, adapter(), modules);
  const handled = new Set<string>();
  try {
    await controlApp.as(scope).run(seed, ids);
    await env.query(`update logic_jobs set available_at = ${env.time(1)}`, [+at(0)]);
    for (let round = 0; round < 40 && handled.size < ids.length; round++) {
      const turns = sweepers.map((sweeper) => sweeper.jobs.sweep({ limit: 2 }).catch((e) => {
        if (!(e instanceof Error) || !e.message.includes("runner interrupted after claim")) throw e;
      }));
      const transitions = ids.filter((id) => !handled.has(id)).map(async (id) => {
        const run = await senders.workflows.get(wf, { runId: id });
        if (run?.status !== "waiting" || !run.waitingFor) return;
        if (Number(id.slice(-2)) % 2 === 0) expect(await senders.workflows.cancel(wf, { runId: id })).toBe(true);
        else expect(await senders.as(scope).run(resume, id)).toBe("resumed");
        handled.add(id);
      });
      await Promise.all([...turns, ...transitions]);
      const expired = [...killed];
      killed.clear();
      for (const id of expired) await expireLease(env, id);
    }
    expect(handled.size).toBe(ids.length);
    for (let round = 0; round < 16; round++) {
      const results = await Promise.all(sweepers.map((sweeper) => sweeper.jobs.sweep({ limit: 1 }).catch((e) => {
        if (!(e instanceof Error) || !e.message.includes("runner interrupted after claim")) throw e;
      })));
      const expired = [...killed];
      killed.clear();
      for (const id of expired) await expireLease(env, id);
      if (!expired.length && results.every((r) => !r?.done)) break;
    }
    const runs = await Promise.all(ids.map((id) => controlApp.workflows.get(wf, { runId: id })));
    expect(runs.map((run) => run?.status)).toEqual(ids.map((_, index) => index % 2 === 0 ? "cancelled" : "done"));
    const effects = await env.effects();
    const duplicates = effects.length - new Set(effects).size;
    expect(effects).toEqual(ids);
    expect(duplicates).toBe(0);
    expect(interrupts).toBeGreaterThan(0);
    expect(interrupts).toBe(Math.floor(claimed / 3));
    expect(ordinary.filter((value) => value.startsWith("key:"))).toEqual(["key:one", "key:two", "key:three"]);
    expect(ordinary.filter((value) => value.startsWith("unique:"))).toEqual(["unique:one"]);
    expect(ordinary.filter((value) => value === "replaced")).toHaveLength(1);
    expect(await env.jobRows()).toEqual([]);
    console.info(`workflow race: ${runs.length} runs, ${interrupts} kills, ${sweepers.length} sweepers, ${duplicates} duplicates (${claimed} claims)`);
  } finally {
    await Promise.all(connections.map((connection) => connection.close()));
  }
});
