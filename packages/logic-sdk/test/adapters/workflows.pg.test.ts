import { expect, test } from "bun:test";
import { z } from "zod";

import { workflowStore } from "../../src/adapters/stored-workflows.ts";
import type { SqlDatabase } from "../../src/index.ts";
import { databaseQueue, outbox } from "../../src/postgres.ts";
import { workflowRaceSuite } from "../conformance/workflow-races.suite.ts";
import { postgresConnections, watchTransactions, type Connections } from "../support/workflow-connections.ts";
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
} from "../support/workflows.ts";

const url = process.env.DATABASE_URL ?? "";
const { event, listener, workflow, fn } = define;
if (url) {
  workflowRaceSuite("Postgres workflow races on separate connections", { databaseQueue, outbox }, () =>
    postgresConnections(url),
  );
}

function pgRace(title: string, run: (db: Connections) => Promise<void>) {
  if (!url) return;
  test(
    title,
    async () => {
      const db = await postgresConnections(url);
      try {
        await run(db);
      } finally {
        await db.close();
      }
    },
    20_000,
  );
}

async function waitForBlocked(env: ReturnType<typeof workflowDb>, pid: unknown, tx?: unknown, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    const [row] = await env.query("select cardinality(pg_blocking_pids($1)) as count", [pid], tx);
    if (Number(row?.count) > 0) return;
  }

  throw new Error("The competing Postgres connection did not block");
}

async function whileRunLocked<T>(
  holder: SqlDatabase,
  worker: SqlDatabase,
  runId: string,
  run: () => Promise<T>,
  advance: () => void,
) {
  const env = workflowDb(holder, "postgres");
  const [backend] = await workflowDb(worker, "postgres").query("select pg_backend_pid() as pid");
  let pending: Promise<T> | undefined;
  try {
    await holder.transaction(async (tx) => {
      await env.query("select run_id from logic_workflow_runs where run_id = $1 for update", [runId], tx);
      pending = run();
      void pending.catch(() => {});
      await waitForBlocked(env, backend!.pid, tx);
      advance();
    });
  } catch (error) {
    await pending?.catch(() => {});
    throw error;
  }

  return pending;
}

pgRace("a step whose own transaction commit fails spends its attempts and throws to the workflow", async (db) => {
  const { database, close } = db.connect();
  const env = workflowDb(database, "postgres");
  let calls = 0;
  let caught: string | undefined;
  const write = fn({
    handler: (ctx) =>
      ctx.db.transaction(async (tx) => {
        calls++;
        await env.query("insert into seam_items (name) values ('duplicate'), ('duplicate')", [], tx);
        return "not committed";
      }),
  });

  const wf = workflow({
    async handler(ctx) {
      try {
        return await ctx.step(write);
      } catch (error) {
        caught = (error as Error).message;
        return caught;
      }
    },
  });

  const start = fn({
    async handler(ctx) {
      return ctx.start(wf, undefined, { runId: "x" });
    },
  });

  const registry = workflowApp(database, outbox(dropSignals(), { backoff: () => 0 }), {
    approvals: { wf, start, write },
  });

  try {
    await env.query("alter table seam_items add unique (name) deferrable initially deferred");
    await registry.as(scope).run(start);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await registry.jobs.sweep({ limit: 1 });
      expect(calls).toBe(attempt);
      expect(await env.effects()).toEqual([]);
      expect(await env.query("select kind,status,attempts,max_attempts,result from logic_workflow_steps")).toEqual([
        { kind: "fn", status: attempt < 3 ? "retry" : "error", attempts: attempt, max_attempts: 3, result: null },
      ]);
    }

    expect(caught).toContain("duplicate key value violates unique constraint");
    expect(await registry.workflows.get(wf, "x")).toMatchObject({ status: "done", output: caught });
  } finally {
    await close();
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
    try {
      const store = workflowStore(sender.database, databaseQueue().workflows);
      const key = { workflow: "approvals.ask", runId: "timed" };
      const deadline = +at(2);
      let now = +at(1);
      const samples: number[] = [];
      const clock = () => {
        samples.push(now);
        return now;
      };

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

      const result = await whileRunLocked(
        holder.database,
        sender.database,
        key.runId,
        () => sender.database.transaction((db) => store.resume(db, key, "decision", { value: "late" }, clock)),
        () => {
          now = deadline;
        },
      );

      expect(result).toBe(expected);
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
    const claim = await database.transaction(async (db) => {
      const row = await store.lockDue(db, await store.sampleClock(db, clock));
      return row && store.claimLocked(db, row, clock);
    });

    expect(claim).toMatchObject({ runId: "older" });
    if (!claim) throw new Error("workflow was not claimed");
    await query("set datestyle to 'SQL, DMY'");
    expect(await database.transaction((db) => store.loadReplay(db, claim))).toMatchObject({
      createdAt: "2026-11-01T04:00:00.000Z",
    });

    expect(await database.transaction((db) => store.get(db, claim))).toMatchObject({
      createdAt: "2026-11-01T04:00:00.000Z",
    });
  } finally {
    await close();
  }
});

pgRace("a blocked completion samples the clock after obtaining the receipt lock", async (db) => {
  const holder = db.connect();
  const worker = db.connect();
  const env = workflowDb(holder.database, "postgres");
  try {
    const run = { workflow: "approvals.wf", runId: "x", receipt: "receipt" };
    await env.query(
      `insert into logic_workflow_runs
      (workflow,run_id,status,scope,depth,created_at,claimed_at,available_at,receipt)
      values ($1,$2,'running','{}',1,${env.time(3)},${env.time(3)},${env.time(3)},$4)`,
      [run.workflow, run.runId, +at(0), run.receipt],
    );

    const store = workflowStore(worker.database, databaseQueue().workflows);
    let now = +at(0);
    const samples: number[] = [];
    const clock = () => {
      samples.push(now);
      return now;
    };

    const result = await whileRunLocked(
      holder.database,
      worker.database,
      run.runId,
      () => worker.database.transaction((db) => store.complete(db, run, { output: undefined }, clock)),
      () => {
        now = +at(2);
      },
    );

    expect(result).toBe(true);
    expect(samples).toEqual([+at(2)]);
    expect(await store.get(worker.database.db, run)).toMatchObject({ finishedAt: at(2).toISOString() });
  } finally {
    await Promise.all([holder.close(), worker.close()]);
  }
});

pgRace("the ordinary job winner gets a full lease after the shared selection", async (db) => {
  const { database, close } = db.connect();
  const { query } = workflowDb(database, "postgres");
  const adapter = databaseQueue({ runIn: "worker", lease: 3_600_000 });
  let selectedAt: string;
  let received: Record<string, unknown>[] | undefined;
  const wf = workflow({ async handler() {} });
  const job = fn({
    async handler() {
      received = await query(
        `select claimed_at >= $1::timestamptz as fresh,
      available_at - claimed_at = interval '1 hour' as full from logic_jobs`,
        [selectedAt],
      );
    },
  });

  const seed = fn({
    handler: (ctx) =>
      ctx.db.transaction(async (tx) => {
        await ctx.schedule(job, undefined, { delay: 0, db: tx });
      }),
  });

  const registry = workflowApp(
    {
      ...database,
      async query(client, statement, params) {
        const rows = await database.query(client, statement, params);
        if (statement === adapter.workflows.statements.lockDueRun) {
          const [sample] = await query("select clock_timestamp()::text as at", [], client);
          selectedAt = String(sample!.at);
        }

        return rows;
      },
    },
    adapter,
    { approvals: { wf, job, seed } },
  );

  try {
    await registry.as(scope).run(seed);
    expect(await registry.jobs.sweep({ limit: 1 })).toEqual({ ...noWork, done: 1 });
    expect(received).toEqual([{ fresh: true, full: true }]);
  } finally {
    await close();
  }
});

for (const renewal of ["loses its receipt", "throws"] as const) {
  pgRace(`a renewal that ${renewal} waits for the committed failure acknowledgement`, async (db) => {
    const { database, close } = db.connect();
    const { query } = workflowDb(database, "postgres");
    const committed = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const observedRenewal = Promise.withResolvers<void>();
    const terminals = new Set<unknown>();
    const losses = new Set<unknown>();
    const reports: unknown[] = [];
    const adapter = outbox(dropSignals(), { lease: 30 });
    const statements = adapter.workflows.statements;
    const read = fn({
      async handler() {
        throw new Error("replacement ran");
      },
    });

    const wf = workflow({
      async handler(ctx) {
        await ctx.step(read);
      },
    });

    const registry = workflowApp(
      {
        ...database,
        async query(client, text, params) {
          const rows = await database.query(client, text, params);
          if (text === statements.fail && rows.length) terminals.add(client);
          if (text === statements.extend && !rows.length) losses.add(client);
          return rows;
        },
        async transaction(run) {
          const { value, terminal, lost } = await database.transaction(async (client) => {
            const value = await run(client);
            return { value, terminal: terminals.delete(client), lost: losses.delete(client) };
          });

          if (terminal) {
            committed.resolve();
            await acknowledge.promise;
          }

          if (lost) {
            observedRenewal.resolve();
            if (renewal === "throws") throw new Error("renewal connection failed");
          }

          return value;
        },
      },
      adapter,
      { approvals: { wf, read } },
      {
        onError(error, info) {
          reports.push({ message: (error as Error).message, ...info });
        },
      },
    );

    try {
      await query(`insert into logic_workflow_runs (workflow,run_id,status,scope,depth,available_at,created_at)
        values ('approvals.wf','x','waiting','{}',1,'2026-01-01T00:00Z','2026-01-01T00:00Z')`);

      await query(`insert into logic_workflow_steps
        (workflow,run_id,step,kind,fn,status,attempts,max_attempts,step_id,reservation_receipt,created_at)
        values ('approvals.wf','x','charge#1','fn','approvals.charge','in_flight',1,2,'old-key','interrupted','2026-01-01T00:00Z')`);

      let returned = false;
      const turning = registry.jobs.sweep({ limit: 1 }).then((outcome) => {
        returned = true;
        return outcome;
      });

      try {
        await Promise.race([committed.promise, turning]);
        expect(await registry.workflows.get(wf, "x")).toMatchObject({
          status: "failed",
          error: { reason: "unknownOutcome" },
        });

        await Promise.race([observedRenewal.promise, turning]);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(returned).toBe(false);
      } finally {
        acknowledge.resolve();
        expect(await turning).toEqual({ ...noWork, failed: 1 });
      }

      expect(reports).toEqual([
        {
          message: "The outcome of step charge#1 is unknown. Check the provider before you retry.",
          source: "approvals.wf",
          workflow: "approvals.wf",
          runId: "x",
          outcome: "failed",
        },
      ]);
    } finally {
      await close();
    }
  });
}

pgRace("sweepers recover interrupted claims while running and expired turns race resumes and cancels", async (db) => {
  const connections = Array.from({ length: 7 }, () => db.connect());
  const control = connections[0]!.database;
  const env = workflowDb(control, "postgres");
  const killed: string[] = [];
  const interrupted = new Error("runner interrupted after claim");
  let claimed = 0;
  const ordinary: string[] = [];
  const incoming = event({ payload });
  const keyed = listener({
    event: () => incoming,
    key: () => "key",
    async handler(_ctx, input) {
      ordinary.push(`key:${input.value}`);
    },
  });

  const unique = listener({
    event: () => incoming,
    unique: () => "unique",
    async handler(_ctx, input) {
      ordinary.push(`unique:${input.value}`);
    },
  });

  const replaced = fn({
    async handler() {
      ordinary.push("replaced");
    },
  });

  const write = fn({
    input: z.string(),
    handler: (ctx, runId) =>
      ctx.db.transaction(async (tx) => {
        await env.effect(runId, tx);
      }),
  });

  const gates = new Map<
    string,
    {
      entered: PromiseWithResolvers<boolean>;
      release: PromiseWithResolvers<void>;
    }
  >();

  async function pause(runId: string, expiring: boolean) {
    const gate = gates.get(runId);
    if (gate) {
      gate.entered.resolve(expiring);
      await gate.release.promise;
    }
  }

  const probe = fn({
    input: z.string(),
    async handler(_ctx, id) {
      await pause(id, false);
    },
  });

  const wf = workflow({
    waits: { armed: payload, decision: payload },
    async handler(ctx) {
      const id = ctx.workflow.runId;
      await ctx.step(write, id);
      await ctx.wait("armed");
      await ctx.step(probe, id);
      return await ctx.wait("decision");
    },
  });

  const seed = fn({
    input: z.array(z.string()),
    handler: (ctx, ids) =>
      ctx.db.transaction(async (tx) => {
        for (const id of ids) await ctx.start(wf, undefined, { runId: id, db: tx });
      }),
  });

  const seedJobs = fn({
    input: z.object({ values: z.array(z.string()), at: z.string() }),
    handler: (ctx, input) =>
      ctx.db.transaction(async (tx) => {
        for (const value of input.values) await ctx.emit(incoming, { value }, { db: tx });
        await ctx.schedule(replaced, undefined, { at: new Date(input.at), replace: true, db: tx });
      }),
  });

  const resume = fn({
    input: z.object({ runId: z.string(), wait: z.enum(["armed", "decision"]) }),
    async handler(ctx, { runId, wait }) {
      return ctx.resume(wf, runId, { wait, value: { value: runId } });
    },
  });

  const modules = { approvals: { wf, write, probe, seed, seedJobs, resume, replaced, incoming, keyed, unique } };
  const adapter = () => outbox(dropSignals(), { lease: 3_600_000 });
  const controlApp = workflowApp(control, adapter(), modules);
  const ids = Array.from({ length: 18 }, (_, i) => `id-${String(i).padStart(2, "0")}`);
  const sweepers = connections.slice(1, 5).map(({ database }) =>
    workflowApp(
      watchTransactions(database, "postgres", {
        async afterCommit({ claims }) {
          for (const claim of claims) {
            if (++claimed % 3 !== 0) continue;
            const id = String(claim.run_id);
            if (gates.has(id)) await pause(id, true);
            else killed.push(id);
            throw interrupted;
          }
        },
      }),
      adapter(),
      modules,
    ),
  );

  const operators = connections.slice(5).map(({ database }) => workflowApp(database, adapter(), modules));
  const sweep = (worker: typeof controlApp) =>
    worker.jobs.sweep({ limit: 1 }).catch((error) => {
      if (error !== interrupted) throw error;
      return noWork;
    });

  async function drain() {
    for (let round = 0; round < 40; round++) {
      const outcomes = await Promise.all(sweepers.map(sweep));
      const expired = killed.splice(0);
      for (const id of expired) await expireLease(env, id);
      if (!expired.length && outcomes.every((result) => !result.done)) return;
    }

    throw new Error("The sweepers did not drain due work");
  }

  const expected = new Map<string, "done" | "cancelled">();
  const races = { running: { resumed: 0, cancelled: 0 }, expired: { resumed: 0, cancelled: 0 } };
  try {
    await controlApp.as(scope).run(seed, ids);
    const staged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transaction = control.db.transaction;
    control.db.transaction = (work: Parameters<SqlDatabase["transaction"]>[0]) =>
      transaction.call(control.db, async (tx: unknown) => {
        const result = await work(tx);
        staged.resolve();
        await release.promise;
        return result;
      });

    const firstApp = workflowApp(control, adapter(), modules);
    const firstAt = new Date(Date.now() + 600_000).toISOString();
    const secondAt = new Date(Date.now() + 700_000).toISOString();
    const first = firstApp.as(scope).run(seedJobs, { values: ["one", "two"], at: firstAt });
    let second: Promise<unknown> | undefined;
    try {
      await Promise.race([staged.promise, first]);
      const sender = workflowDb(connections[5]!.database, "postgres");
      const observer = workflowDb(connections[6]!.database, "postgres");
      const [senderPid] = await sender.query("select pg_backend_pid() as pid");
      second = operators[0]!.as(scope).run(seedJobs, { values: ["three"], at: secondAt });
      void second.catch(() => {});
      await waitForBlocked(observer, senderPid!.pid, undefined, 500);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
      control.db.transaction = transaction;
    }

    expect(
      await env.query("select job->>'runAt' as scheduled from logic_jobs where job->>'fn' = 'approvals.replaced'"),
    ).toEqual([{ scheduled: secondAt }]);

    await env.query(
      "update logic_workflow_runs set available_at = $1::timestamptz + interval '10 seconds' * (1 + right(run_id, 2)::int)",
      [at(0).toISOString()],
    );

    await env.query(
      `update logic_jobs set available_at = $1::timestamptz + make_interval(secs => case
      when job->>'fn' = 'approvals.replaced' then 45
      when job->>'listener' = 'approvals.unique' then 25
      when job->'envelope'->'payload'->>'value' = 'one' then 15
      when job->'envelope'->'payload'->>'value' = 'two' then 35
      else 55 end)`,
      [at(0).toISOString()],
    );

    expect(await sweep(sweepers[0]!)).toEqual({ ...noWork, done: 1 });
    expect(await env.effects()).toEqual([ids[0]]);
    expect(await sweep(sweepers[0]!)).toEqual({ ...noWork, done: 1 });
    expect(ordinary).toEqual(["key:one"]);
    await drain();
    expect(await env.effects()).toEqual(ids);

    for (let start = 0; start < ids.length; start += sweepers.length) {
      const group = ids.slice(start, start + sweepers.length);
      await Promise.all(
        group.map(async (runId, i) => {
          expect(await operators[i % operators.length]!.as(scope).run(resume, { runId, wait: "armed" })).toBe(
            "resumed",
          );

          gates.set(runId, { entered: Promise.withResolvers<boolean>(), release: Promise.withResolvers<void>() });
        }),
      );

      const turns = group.map((_, i) => sweep(sweepers[i]!));
      try {
        const expiring = await Promise.race([
          Promise.all(group.map((id) => gates.get(id)!.entered.promise)),
          Promise.race(turns).then(() => {
            throw new Error("A turn ended before its race barrier");
          }),
        ]);

        for (const [i, id] of group.entries()) {
          if (expiring[i]) await expireLease(env, id);
        }

        await Promise.all(
          group.map(async (runId, i) => {
            const operator = operators[i % operators.length]!;
            expect(await operator.workflows.get(wf, runId)).toMatchObject({ status: "running" });
            const counts = races[expiring[i] ? "expired" : "running"];
            if (counts.resumed === counts.cancelled) {
              counts.resumed++;
              expect(await operator.as(scope).run(resume, { runId, wait: "decision" })).toBe("kept");
              expected.set(runId, "done");
            } else {
              counts.cancelled++;
              expect(await operator.workflows.cancel(wf, runId)).toBe(true);
              expected.set(runId, "cancelled");
            }
          }),
        );
      } finally {
        for (const gate of gates.values()) gate.release.resolve();
        gates.clear();
        await Promise.all(turns);
      }

      await drain();
    }

    for (const count of Object.values(races).flatMap(Object.values)) expect(count).toBeGreaterThan(0);
    const runs = await Promise.all(ids.map((runId) => controlApp.workflows.get(wf, runId)));
    expect(runs.map((run) => run?.status)).toEqual(ids.map((id) => expected.get(id)));
    for (const run of runs) if (run?.status === "done") expect(run.output).toEqual({ value: run.runId });
    expect(await env.effects()).toEqual(ids);
    expect(ordinary.filter((value) => value.startsWith("key:"))).toEqual(["key:one", "key:two", "key:three"]);
    expect(ordinary.filter((value) => value.startsWith("unique:"))).toEqual(["unique:one"]);
    expect(ordinary.filter((value) => value === "replaced")).toHaveLength(1);
    expect(await env.jobRows()).toEqual([]);
  } finally {
    await Promise.all(connections.map((connection) => connection.close()));
  }
});
